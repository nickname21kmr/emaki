package app.emaki.mobile

import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.util.Log
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.zIndex
import androidx.lifecycle.lifecycleScope
import app.emaki.mobile.core.EmakiApi
import app.emaki.mobile.core.HostPort
import app.emaki.mobile.core.SiteBridge
import app.emaki.mobile.platform.serverStore
import app.emaki.mobile.ui.EmakiTheme
import app.emaki.mobile.ui.Glyphs
import app.emaki.mobile.ui.LocalPaper
import app.emaki.mobile.ui.Muted
import app.emaki.mobile.ui.Notice
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * App 里的站内浏览（docs/plugins.md 第 6 节 site@1）：在 App 里打开插件对应的外部网站本身（比如 Pixiv），网站原来的样子、功能都不动，
 * 加载插件给它的脚本（多选、「下载到 Emaki」这类按钮）。网页和它的状态在 SiteSession 里：关掉这里（回到 Emaki）时留着，
 * 下次打开接着看（同一页、前进后退的记录、选了的作品）。
 *
 * - 单独一个 WebView：网站的 Cookie 在 App 里一直留着，在这里登录一次就记住（和手机浏览器是分开的）；
 * - 顶栏：「← Emaki」回去，后退、前进（网站里的，单页应用在页面里跳转也算）；
 * - 返回键先在网站里后退，退到头回到 Emaki；
 * - 从图片来源的链接打开的（插件接管的链接 link@1，docs/plugins.md 12.7）：直接打开到那个地址（这个网站的才行，Site.startUrl），
 *   接在留着的网页的前进后退记录里；从 Emaki 的「Pixiv」点进来的接着看上次那一页。
 */
class SiteActivity : ComponentActivity() {
    private var session by mutableStateOf<SiteSession?>(null)
    private var error by mutableStateOf<String?>(null)

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.auto(android.graphics.Color.TRANSPARENT, android.graphics.Color.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.auto(android.graphics.Color.TRANSPARENT, android.graphics.Color.TRANSPARENT),
        )
        super.onCreate(savedInstanceState)
        val pluginId = intent.getStringExtra(EXTRA_PLUGIN).orEmpty()
        val siteId = intent.getStringExtra(EXTRA_SITE).orEmpty()
        val host = intent.getStringExtra(EXTRA_HOST).orEmpty()
        val portNo = intent.getIntExtra(EXTRA_PORT, 0)
        val url = intent.getStringExtra(EXTRA_URL)
        val saved = serverStore(this).load()
        if (saved == null || host.isEmpty() || portNo == 0) {
            error = "还没有连上电脑"
        } else {
            val key = SiteSession.key(pluginId, siteId, host, portNo, saved.token)
            val a = EmakiApi(HostPort(host, portNo), saved.fingerprintBytes).sites(saved.token)
            val held = SiteSession.current(key)
            if (held != null) {
                session = held
                if (url != null) held.open(url)
            }
            lifecycleScope.launch {
                try {
                    // EmakiApi 读响应在调用的线程上：不能在主线程
                    val text = withContext(Dispatchers.IO) { a.list() }
                    val s = SiteBridge.parseSites(text).firstOrNull { it.pluginId == pluginId && it.id == siteId }
                    when {
                        // 留着的网页接着看；电脑上的插件更新了，下次整页加载用新的脚本
                        held != null -> if (s != null) held.site = s
                        s == null -> error = "这个网站的插件停用了，或者电脑上没有它"
                        else -> session = SiteSession.start(this@SiteActivity, key, s, a).also { it.open(url) }
                    }
                } catch (e: Exception) {
                    Log.w(TAG, "取站点脚本失败", e)
                    if (held == null) error = "连不上电脑：${e.message ?: e.javaClass.simpleName}"
                }
            }
        }
        setContent {
            EmakiTheme {
                Screen()
            }
        }
    }

    override fun onDestroy() {
        // 网页不扔：摘下来留着，下次打开接着看
        session?.detach(this)
        super.onDestroy()
    }

    @Composable
    private fun Screen() {
        val p = LocalPaper.current
        val s = session
        BackHandler(enabled = s?.canGoBack == true) { s?.goBack() }
        Column(Modifier.fillMaxSize().background(p.canvas).safeDrawingPadding()) {
            // 顶栏放在上层、自己有底色：嵌进来的 WebView 不会自动裁剪，画出界时不能盖住它
            Row(
                Modifier.fillMaxWidth().zIndex(1f).background(p.canvas).height(44.dp).padding(horizontal = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                TextButton(onClick = { finish() }, modifier = Modifier.testTag("site:close")) {
                    Text("← Emaki", color = p.fg, fontSize = 14.sp)
                }
                Text(
                    text = s?.site?.title?.let { t -> if (s.pageTitle.isNotBlank()) "$t · ${s.pageTitle}" else t } ?: "",
                    color = p.fgMuted,
                    fontSize = 13.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f).padding(horizontal = 8.dp),
                )
                if (s != null) {
                    HistoryButton(Glyphs.ChevronLeft, "后退", s.canGoBack, "site:back") { s.goBack() }
                    HistoryButton(Glyphs.ChevronRight, "前进", s.canGoForward, "site:forward") { s.goForward() }
                }
            }
            Box(Modifier.fillMaxSize().clipToBounds()) {
                when {
                    error != null -> Column(Modifier.padding(24.dp)) { Notice(error!!, danger = true) }
                    s == null -> Muted("正在打开…", Modifier.padding(24.dp))
                    else -> AndroidView(factory = { s.attach(this@SiteActivity) }, modifier = Modifier.fillMaxSize().clipToBounds().testTag("site:web"))
                }
                if (s != null && s.progress < 1f) {
                    LinearProgressIndicator(
                        progress = { s.progress.coerceAtLeast(0.05f) },
                        color = p.shu,
                        trackColor = Color.Transparent,
                        modifier = Modifier.fillMaxWidth().height(2.dp).align(Alignment.TopCenter),
                    )
                }
            }
        }
    }

    /** 顶栏的后退、前进：退不了、进不了时灰着（位置不跳） */
    @Composable
    private fun HistoryButton(icon: ImageVector, label: String, enabled: Boolean, tag: String, onClick: () -> Unit) {
        val p = LocalPaper.current
        IconButton(onClick = onClick, enabled = enabled, modifier = Modifier.size(40.dp).testTag(tag)) {
            Icon(icon, label, Modifier.size(22.dp), tint = if (enabled) p.fg else p.fgSubtle.copy(alpha = 0.45f))
        }
    }

    companion object {
        private const val TAG = "EmakiSite"
        private const val EXTRA_PLUGIN = "plugin"
        private const val EXTRA_SITE = "site"
        private const val EXTRA_HOST = "host"
        private const val EXTRA_PORT = "port"
        private const val EXTRA_URL = "url"

        /** url：打开到网站上的这个地址（不是这个网站的就去起始页，Site.startUrl）；null：留着的网页接着看，没有就是起始页 */
        fun intent(context: Context, address: HostPort, pluginId: String, siteId: String, url: String? = null): Intent =
            Intent(context, SiteActivity::class.java)
                .putExtra(EXTRA_PLUGIN, pluginId)
                .putExtra(EXTRA_SITE, siteId)
                .putExtra(EXTRA_HOST, address.host)
                .putExtra(EXTRA_PORT, address.port)
                .putExtra(EXTRA_URL, url)
    }
}
