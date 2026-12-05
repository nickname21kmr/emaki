package app.emaki.mobile

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.content.MutableContextWrapper
import android.graphics.Bitmap
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebMessage
import android.webkit.WebMessagePort
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import app.emaki.mobile.core.Site
import app.emaki.mobile.core.SiteApi
import app.emaki.mobile.core.SiteBridge
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.UUID

/**
 * 站内浏览的一次会话（docs/plugins.md 第 6 节 site@1）：网站的网页（WebView）和它的状态。
 *
 * 关掉站内浏览（回到 Emaki）时网页留着，下次打开接着看：同一页、滚到的地方、前进后退的记录、选了的作品、
 * 还在查原图地址的下载都在（2026-12-03 起；以前每次关掉都扔掉网页，再打开从起始页开始）。
 * App 退出（Emaki 那一页关掉）、换了电脑或凭证就扔掉；进程被系统收掉了也从起始页开始。
 *
 * 网页挂在哪个 Activity 上会变：用 MutableContextWrapper 建 WebView，挂上时换成那个 Activity（下拉框、弹窗要 Activity），
 * 摘下来时换回 Application，不拿着关掉的 Activity。
 *
 * - 每次整页加载完，在插件声明的网站（matches）上注入：先一小段引导代码（window.__emakiSite），再插件的脚本；
 *   然后用系统的消息通道把一个端口交给这个网站的主页面（postWebMessage 指定来源，消息带一次性口令），页面里的广告框拿不到；
 * - 页面经端口发来的调用：只认这个插件自己的命令，用设备凭证转给电脑（POST /api/plugins/<插件>/call），结果原样回给页面；
 * - 网站里点到的 http(s) 链接都在这里打开（登录页、作品页），别的（pixiv:// 这类拉起别的 App 的）不管。
 */
class SiteSession private constructor(activity: Activity, val key: String, site: Site, private val api: SiteApi) {
    private val app: Context = activity.applicationContext
    private val holder = MutableContextWrapper(activity)
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val main = Handler(Looper.getMainLooper())

    /** 电脑上的插件更新了换成新的：下次整页加载注入新的脚本 */
    var site: Site = site

    var progress by mutableFloatStateOf(0f)
        private set
    var canGoBack by mutableStateOf(false)
        private set
    var canGoForward by mutableStateOf(false)
        private set
    var pageTitle by mutableStateOf("")
        private set

    /**
     * 交给页面的端口：每次整页加载一个。单页应用在页面里跳转时 WebView 也会报「加载完」，那时页面还在用原来的端口，
     * 所以不另建；回复发回请求来的那个端口
     */
    private val ports = mutableListOf<WebMessagePort>()

    val web: WebView = build()

    /** 挂到这个 Activity 上（从上一个 Activity 上摘下来） */
    fun attach(activity: Activity): WebView {
        (web.parent as? ViewGroup)?.removeView(web)
        holder.baseContext = activity
        web.onResume()
        return web
    }

    /** 这个 Activity 关了：摘下来留着（已经挂到新的 Activity 上了就不动） */
    fun detach(activity: Activity) {
        if (holder.baseContext !== activity) return
        (web.parent as? ViewGroup)?.removeView(web)
        holder.baseContext = app
        web.onPause()
        CookieManager.getInstance().flush()
    }

    /** url：去网站上的这个地址（不是这个网站的就去起始页，Site.startUrl）；接在前进后退的记录里 */
    fun open(url: String?) = web.loadUrl(site.startUrl(url))

    fun goBack() {
        if (web.canGoBack()) web.goBack()
    }

    fun goForward() {
        if (web.canGoForward()) web.goForward()
    }

    private fun destroy() {
        scope.cancel()
        ports.forEach { runCatching { it.close() } }
        ports.clear()
        (web.parent as? ViewGroup)?.removeView(web)
        web.stopLoading()
        web.destroy()
        CookieManager.getInstance().flush()
    }

    private fun history(view: WebView) {
        canGoBack = view.canGoBack()
        canGoForward = view.canGoForward()
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun build(): WebView {
        val w = WebView(holder)
        w.layoutParams = ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        w.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            setSupportMultipleWindows(false)
            mediaPlaybackRequiresUserGesture = true
        }
        CookieManager.getInstance().apply {
            setAcceptCookie(true)
            // 网站的登录页可能用到别的域名（验证码）
            setAcceptThirdPartyCookies(w, true)
        }
        w.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val scheme = request.url.scheme?.lowercase()
                // 网站里的链接都在这里打开；拉起别的 App 的（pixiv://、intent://）不管
                return scheme != "http" && scheme != "https"
            }

            override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
                progress = 0f
            }

            override fun onPageFinished(view: WebView, url: String?) {
                progress = 1f
                history(view)
                inject(view, url)
            }

            // 单页应用在页面里跳转（pushState）也算一步：前进后退跟着变
            override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) = history(view)
        }
        w.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView, newProgress: Int) {
                progress = newProgress / 100f
            }

            override fun onReceivedTitle(view: WebView, title: String?) {
                pageTitle = title?.removeSuffix(" - pixiv")?.removeSuffix(" [pixiv]")?.trim().orEmpty()
            }
        }
        return w
    }

    /** 整页加载完：在插件声明的网站上注入引导代码和插件的脚本，再把消息端口交给主页面 */
    private fun inject(view: WebView, url: String?) {
        val s = site
        val uri = Uri.parse(url ?: return)
        if (uri.scheme != "https" || !s.matches(uri.host)) return
        val nonce = UUID.randomUUID().toString()
        // 页面里已经有桥接（单页应用在页面里跳转）：不再注入
        view.evaluateJavascript("!!window.__emakiSite") { has ->
            if (has == "true") return@evaluateJavascript
            connect(view, s, uri, nonce)
        }
    }

    private fun connect(view: WebView, s: Site, uri: Uri, nonce: String) {
        view.evaluateJavascript("${SiteBridge.bootstrap(nonce)}\n;${s.code}\n;true") {
            // 只交给这个网站的主页面（期间跳到了别的网站，消息就不会送到）
            val (ours, theirs) = view.createWebMessageChannel()
            ports += ours
            ours.setWebMessageCallback(
                object : WebMessagePort.WebMessageCallback() {
                    override fun onMessage(p: WebMessagePort, message: WebMessage) {
                        handle(p, s, message.data ?: return)
                    }
                },
                main,
            )
            view.postWebMessage(WebMessage(SiteBridge.portMessage(nonce), arrayOf(theirs)), Uri.parse("https://${uri.host}"))
        }
    }

    /** 页面发来的一次调用：只认这个插件自己的命令，转给电脑，结果回给页面（站内浏览关着时也照常，比如刚点了下载就回了 Emaki） */
    private fun handle(p: WebMessagePort, s: Site, data: String) {
        val request = SiteBridge.parse(data, s.pluginId)
        val rid = runCatching { org.json.JSONObject(data).optLong("rid") }.getOrDefault(0L)
        val r = request.getOrElse {
            runCatching { p.postMessage(WebMessage(SiteBridge.failure(rid, it.message ?: "调用不对"))) }
            return
        }
        scope.launch {
            val reply = try {
                SiteBridge.reply(r.rid, withContext(Dispatchers.IO) { api.call(s.pluginId, SiteBridge.callBody(r)) })
            } catch (e: Exception) {
                SiteBridge.failure(r.rid, e.message ?: "连不上电脑")
            }
            // 端口关了（页面换了）就算了
            runCatching { p.postMessage(WebMessage(reply)) }
        }
    }

    companion object {
        /** 同一时间只留一个（只有一个站内浏览）；不拿着 Activity：网页摘下来时换回了 Application */
        @SuppressLint("StaticFieldLeak")
        private var current: SiteSession? = null

        /** 哪个插件的哪个网站、连的哪台电脑、用的哪个凭证：变了就不接着用 */
        fun key(pluginId: String, siteId: String, host: String, port: Int, token: String): String =
            listOf(pluginId, siteId, host, port.toString(), token.hashCode().toString()).joinToString("|")

        /** 留着的会话（同一个网站、同一台电脑） */
        fun current(key: String): SiteSession? = current?.takeIf { it.key == key }

        /** 新开一个（留着的别的扔掉） */
        fun start(activity: Activity, key: String, site: Site, api: SiteApi): SiteSession {
            close()
            return SiteSession(activity, key, site, api).also { current = it }
        }

        /** App 退出：扔掉留着的网页 */
        fun close() {
            current?.destroy()
            current = null
        }
    }
}
