/**
 * 运行模型的统一管理（2026-12-05）：显卡上跑的模型（识别、姿势……）什么时候加载、什么时候关，都由这里决定。
 * 每种模型一个位置（slot：tagger、pose），一个位置同一时间一个子进程；同一个位置换模型（识别从 PixAI 换成旧图的 WD、
 * 出错后换成一张一批或 CPU）先关旧的、等它退出放掉显存再起新的。参数各模型自己配（profiles.ts），方法是同一套：
 *
 * - 用完留一段时间再关（profiles.ts 的 idleMs，现在都是 60 秒）：一张一张下图时不用每张都重新加载，没活了也不一直占着显存。
 * - 加载前看放不放得下（参照 ComfyUI 的 free_memory）：要的 = 这个模型的占用 + 预留（Windows 上 600 MB，16 GB 以上的卡 700 MB，
 *   都是 ComfyUI 的数）。不够就先关掉同一块卡上空闲着的别的模型（最久没用的先关，正在用的不动）；还不够就不加载，
 *   抛 VramBusyError，任务过一会儿再试（services/pipeline.ts）——不退回 CPU：别的程序（游戏）占着显卡时再把 CPU 占满，
 *   游戏会很卡（用户 2026-12-05）。所以 16 GB 的卡识别、姿势两个都留着，8 GB 带 2K 屏的卡放不下两个就一次只留一个，不用写死。
 * - 读不到显存（不是 Windows、计数器坏了、还不知道用哪块卡）就不判断，只按空闲时间关；在 CPU 上跑的不判断显存。
 *
 * 调研（Ollama、ComfyUI、Immich、LM Studio、LocalAI、InvokeAI 怎么管内置模型）和实测见 docs/core-architecture.md 7.1。
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { defaultGpuMemoryProbe, type GpuMemory, type GpuMemoryProbe } from './gpuMemory.ts';
import type { ModelProfile } from './profiles.ts';

export interface ResidentModel {
  dispose(): Promise<void>;
  /** 子进程还活着；没有这个属性的按活着算 */
  readonly alive?: boolean;
}

const GB = 1024 ** 3;
const MB = 1024 ** 2;
const gb = (n: number) => `${(n / GB).toFixed(1)} GB`;

/** 预留（参照 ComfyUI 在 Windows 上的 EXTRA_RESERVED_VRAM：600 MB，16 GB 以上的卡多 100 MB） */
export const reserveBytes = (total: number): number => (total > 15 * GB ? 700 : 600) * MB;

/**
 * 显存不够、关掉空闲的别的模型也不够（别的程序占着）：这次不加载（或者跑到一半显卡报显存不够，tagger/resilient.ts），
 * 任务过一会儿再试（services/pipeline.ts 的 VRAM_RETRY_MS），不退回 CPU
 */
export class VramBusyError extends Error {
  constructor(
    readonly label: string,
    readonly needBytes: number | null = null,
    readonly freeBytes: number | null = null,
  ) {
    super(
      needBytes !== null && freeBytes !== null
        ? `显存不够：${label}要约 ${gb(needBytes)}，显卡现在只剩 ${gb(freeBytes)}（别的程序占着），过一会儿再试`
        : `显存不够：${label}跑不下（别的程序占着显存），过一会儿再试`,
    );
    this.name = 'VramBusyError';
  }
}

interface Entry {
  slot: string;
  key: string;
  profile: ModelProfile;
  /** 在第几块卡上（DirectML 的 deviceId）；CPU 上、不知道哪块卡是 null */
  adapter: number | null;
  client: Promise<ResidentModel>;
  inUse: boolean;
  lastUsed: number;
  /** 空闲着的什么时候关（release 时定的） */
  closeAt: number;
  timer: NodeJS.Timeout | null;
}

export class ModelResidency {
  private readonly entries = new Map<string, Entry>();
  /** 正在关的子进程（每个位置）：起新的之前等它退出、显存放掉 */
  private readonly closing = new Map<string, Promise<void>>();
  /** 加载的决定一个一个做：两个任务同时要模型时，不会都以为放得下 */
  private chain: Promise<unknown> = Promise.resolve();
  private readonly now: () => number;
  private readonly log: (m: string) => void;

  constructor(
    private readonly probe: GpuMemoryProbe | null,
    o: { now?: () => number; log?: (m: string) => void; settleMs?: number } = {},
  ) {
    this.now = o.now ?? Date.now;
    this.log = o.log ?? ((m) => console.log(`[models] ${m}`));
    this.settleMs = o.settleMs ?? 500;
  }
  /** 关掉一个模型以后等多久再读显存（驱动放掉显存、计数器更新） */
  private readonly settleMs: number;

  /**
   * 要用 slot 上的 key 这个模型：已经加载着就直接用（停掉它的空闲倒计时），否则按上面的规则腾地方、加载。
   * adapter：在第几块卡上跑（CPU 上、不知道是 null，不判断显存）
   */
  acquire<T extends ResidentModel>(slot: string, key: string, profile: ModelProfile, adapter: number | null, start: () => Promise<T>): Promise<T> {
    const p = this.chain.then(() => this.load(slot, key, profile, adapter, start));
    this.chain = p.catch(() => undefined);
    return p as Promise<T>;
  }

  private async load(slot: string, key: string, profile: ModelProfile, adapter: number | null, start: () => Promise<ResidentModel>): Promise<ResidentModel> {
    const cur = this.entries.get(slot);
    if (cur && cur.key === key) {
      this.touch(cur);
      const c = await cur.client.catch(() => null);
      if (c && c.alive !== false) return c;
      // 子进程没了（崩了、被关了）：重新起
      if (this.entries.get(slot) === cur) this.entries.delete(slot);
    } else if (cur) {
      await this.close(slot);
      // 等驱动放掉旧模型的显存再读
      if (adapter !== null) await sleep(this.settleMs);
    }
    await this.closing.get(slot);
    if (adapter !== null) await this.makeRoom(slot, profile, adapter, !!cur && cur.key !== key);
    const entry: Entry = { slot, key, profile, adapter, client: start(), inUse: true, lastUsed: this.now(), closeAt: 0, timer: null };
    this.entries.set(slot, entry);
    entry.client.catch(() => {
      if (this.entries.get(slot) === entry) this.entries.delete(slot);
    });
    return entry.client;
  }

  private touch(e: Entry): void {
    if (e.timer) clearTimeout(e.timer);
    e.timer = null;
    e.inUse = true;
    e.lastUsed = this.now();
  }

  /** 放得下才返回；放不下就先关空闲的别的模型，还不够抛 VramBusyError。closed：刚关过模型（读数可能还没降下来） */
  private async makeRoom(slot: string, profile: ModelProfile, adapter: number, closed: boolean): Promise<void> {
    let waited = false;
    for (;;) {
      const mem = await this.read(adapter);
      if (!mem) return;
      const need = profile.vramBytes + reserveBytes(mem.total);
      const free = mem.total - mem.used;
      if (free >= need) return;
      const victim = [...this.entries.values()]
        .filter((e) => e.slot !== slot && !e.inUse && e.adapter === adapter)
        .sort((a, b) => a.lastUsed - b.lastUsed)[0];
      if (!victim && closed && !waited) {
        // 刚关掉的模型的显存可能还没放完：多等一会儿再读一次再下结论
        waited = true;
        await sleep(this.settleMs * 3);
        continue;
      }
      if (!victim) {
        this.log(`显存不够放${profile.label}：要约 ${gb(need)}，只剩 ${gb(free)}，等一会儿再试`);
        throw new VramBusyError(profile.label, need, free);
      }
      this.log(`显存不够放${profile.label}（要约 ${gb(need)}，只剩 ${gb(free)}），先关掉空闲的${victim.profile.label}`);
      await this.close(victim.slot);
      closed = true;
      await sleep(this.settleMs);
    }
  }

  private async read(adapter: number): Promise<GpuMemory | null> {
    if (!this.probe) return null;
    try {
      return await this.probe.read(adapter);
    } catch {
      return null;
    }
  }

  /** 用完了：开始空闲倒计时（idleMs 不给按这个模型的配置），到点关掉 */
  release(slot: string, idleMs?: number): void {
    const e = this.entries.get(slot);
    if (!e) return;
    if (e.timer) clearTimeout(e.timer);
    const ms = idleMs ?? e.profile.idleMs;
    e.inUse = false;
    e.lastUsed = this.now();
    e.closeAt = e.lastUsed + ms;
    e.timer = setTimeout(() => {
      if (this.entries.get(slot) === e) void this.close(slot);
    }, ms);
    e.timer.unref();
  }

  /** 马上关掉这个位置上的模型（换设置、取消、腾地方）；没有就等正在关的 */
  close(slot: string): Promise<void> {
    const e = this.entries.get(slot);
    if (!e) return this.closing.get(slot) ?? Promise.resolve();
    this.entries.delete(slot);
    if (e.timer) clearTimeout(e.timer);
    const p = e.client.then((c) => c.dispose()).catch(() => {});
    this.closing.set(slot, p);
    void p.finally(() => {
      if (this.closing.get(slot) === p) this.closing.delete(slot);
    });
    return p;
  }

  /** 这个位置上有没有模型（加载着、或者空闲着还没关） */
  loaded(slot: string): boolean {
    return this.entries.has(slot);
  }

  /**
   * slot 上的模型什么时候会关（正在用的按「现在 + 它的空闲时间」算，至少要等这么久）；没有加载是 null。
   * 姿势检测据此决定等多久（识别模型关掉以后再加载姿势模型，免得来回换着加载）
   */
  freeAt(slot: string): number | null {
    const e = this.entries.get(slot);
    if (!e) return null;
    return e.inUse ? this.now() + e.profile.idleMs : e.closeAt;
  }

  /** 不用关掉别的模型就放得下这个模型吗（现读显存；读不到当放得下） */
  async fitsNow(profile: ModelProfile, adapter: number | null): Promise<boolean> {
    if (adapter === null) return true;
    const mem = await this.read(adapter);
    if (!mem) return true;
    return mem.total - mem.used >= profile.vramBytes + reserveBytes(mem.total);
  }

  /** 关掉全部（退出时） */
  async closeAll(): Promise<void> {
    await Promise.all([...this.entries.keys()].map((s) => this.close(s)));
    this.probe?.close();
  }
}

/** 这个进程里的那一份（识别、姿势的客户端都用它） */
export const models = new ModelResidency(defaultGpuMemoryProbe((m) => console.log(`[models] ${m}`)));
