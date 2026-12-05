import { afterEach, describe, expect, it, vi } from 'vitest';
import { pickAdapter, type GpuMemory, type GpuMemoryProbe } from './gpuMemory.ts';
import type { ModelProfile } from './profiles.ts';
import { ModelResidency, reserveBytes, VramBusyError } from './residency.ts';

const GB = 1024 ** 3;
const MB = 1024 ** 2;
const TAGGER: ModelProfile = { label: '识别模型', vramBytes: 2.7 * GB, idleMs: 60_000 };
const POSE: ModelProfile = { label: '姿势模型', vramBytes: 1.2 * GB, idleMs: 60_000 };

/** 一块假卡：加载的模型占显存，关掉就放掉；other 是别的程序（游戏）占的 */
function fakeGpu(total: number, other: number) {
  const loaded = new Map<string, number>();
  const gpu = {
    other,
    loaded,
    probe: {
      read: async (adapter: number): Promise<GpuMemory | null> =>
        adapter === 0 ? { total, used: gpu.other + [...loaded.values()].reduce((a, b) => a + b, 0) } : null,
      close: vi.fn(),
    } satisfies GpuMemoryProbe,
    /** 起一个模型（占 bytes），返回假的客户端 */
    start: (name: string, bytes: number) => async () => {
      loaded.set(name, bytes);
      const c = {
        name,
        dead: false,
        get alive() {
          return !c.dead;
        },
        dispose: vi.fn(async () => {
          loaded.delete(name);
        }),
      };
      return c;
    },
  };
  return gpu;
}

const make = (probe: GpuMemoryProbe | null, log: string[] = []) => new ModelResidency(probe, { settleMs: 0, log: (m) => log.push(m) });

afterEach(() => {
  vi.useRealTimers();
});

describe('运行模型的统一管理（ModelResidency）', () => {
  it('同一个模型还加载着就直接用；同一个位置换模型先关旧的', async () => {
    const gpu = fakeGpu(16 * GB, 6 * GB);
    const m = make(gpu.probe);
    const a = await m.acquire('tagger', 'pixai', TAGGER, 0, gpu.start('pixai', 2.7 * GB));
    m.release('tagger');
    const b = await m.acquire('tagger', 'pixai', TAGGER, 0, gpu.start('pixai-2', 2.7 * GB));
    expect(b).toBe(a);
    m.release('tagger');
    const c = await m.acquire('tagger', 'wd', TAGGER, 0, gpu.start('wd', 3.2 * GB));
    expect(a.dispose).toHaveBeenCalledOnce();
    expect(c.name).toBe('wd');
    expect([...gpu.loaded.keys()]).toEqual(['wd']);
  });

  it('子进程没了（崩了）就重新起', async () => {
    const gpu = fakeGpu(16 * GB, 6 * GB);
    const m = make(gpu.probe);
    const a = await m.acquire('pose', 'p', POSE, 0, gpu.start('pose', 1.2 * GB));
    a.dead = true;
    m.release('pose');
    const b = await m.acquire('pose', 'p', POSE, 0, gpu.start('pose-2', 1.2 * GB));
    expect(b).not.toBe(a);
    expect(b.name).toBe('pose-2');
  });

  it('16 GB 的卡放得下两个：都留着，不关别的', async () => {
    const gpu = fakeGpu(16 * GB, 6 * GB);
    const m = make(gpu.probe);
    await m.acquire('tagger', 't', TAGGER, 0, gpu.start('tagger', 2.7 * GB));
    m.release('tagger');
    await m.acquire('pose', 'p', POSE, 0, gpu.start('pose', 1.2 * GB));
    expect(m.loaded('tagger')).toBe(true);
    expect(m.loaded('pose')).toBe(true);
  });

  it('放不下：先关同一块卡上空闲的别的模型（最久没用的先关），正在用的不动', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    // 8 GB 的卡，别的程序占 3 GB：识别 2.7 + 姿势 1.2 + 预留 0.6 放不下第三个
    const gpu = fakeGpu(8 * GB, 3 * GB);
    const log: string[] = [];
    const m = make(gpu.probe, log);
    await m.acquire('a', 'a', POSE, 0, gpu.start('a', 1.2 * GB));
    m.release('a');
    vi.advanceTimersByTime(1000);
    await m.acquire('b', 'b', POSE, 0, gpu.start('b', 1.2 * GB));
    m.release('b');
    vi.advanceTimersByTime(1000);
    await m.acquire('c', 'c', POSE, 0, gpu.start('c', 1.2 * GB)); // 在用，不 release
    // 现在 3 + 3.6 = 6.6 用着，剩 1.4；识别要 2.7 + 0.6
    await m.acquire('tagger', 't', TAGGER, 0, gpu.start('tagger', 2.7 * GB));
    expect([...gpu.loaded.keys()].sort()).toEqual(['c', 'tagger']);
    expect(log.some((l) => l.includes('先关掉空闲的'))).toBe(true);
  });

  it('关掉空闲的也放不下（别的程序占着）：抛 VramBusyError，不加载；正在用的不关', async () => {
    const gpu = fakeGpu(8 * GB, 5 * GB);
    const m = make(gpu.probe);
    const pose = await m.acquire('pose', 'p', POSE, 0, gpu.start('pose', 1.2 * GB)); // 在用
    const start = vi.fn(gpu.start('tagger', 2.7 * GB));
    const err = await m.acquire('tagger', 't', TAGGER, 0, start).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(VramBusyError);
    expect((err as VramBusyError).message).toMatch(/显存不够：识别模型要约 3\.3 GB，显卡现在只剩 1\.8 GB/);
    expect(start).not.toHaveBeenCalled();
    expect(pose.dispose).not.toHaveBeenCalled();
    expect(m.loaded('tagger')).toBe(false);
    // 别的程序退出了：再试就能加载
    gpu.other = 2 * GB;
    await m.acquire('tagger', 't', TAGGER, 0, start);
    expect(m.loaded('tagger')).toBe(true);
  });

  it('读不到显存（不是 Windows、计数器坏了）、在 CPU 上：不判断，照常加载', async () => {
    const gpu = fakeGpu(4 * GB, 4 * GB);
    await make(null).acquire('tagger', 't', TAGGER, 0, gpu.start('a', 1));
    await make(gpu.probe).acquire('tagger', 't', TAGGER, null, gpu.start('b', 1));
    await make(gpu.probe).acquire('tagger', 't', TAGGER, 1, gpu.start('c', 1)); // 第 1 块卡读不到
    const broken = { read: async () => Promise.reject(new Error('坏了')), close() {} };
    await make(broken).acquire('tagger', 't', TAGGER, 0, gpu.start('d', 1));
    expect(gpu.loaded.size).toBe(4);
  });

  it('用完空闲到点关掉；到点前又用了就接着用、重新计时', async () => {
    vi.useFakeTimers();
    const gpu = fakeGpu(16 * GB, 6 * GB);
    const m = make(gpu.probe);
    const a = await m.acquire('pose', 'p', POSE, 0, gpu.start('pose', 1.2 * GB));
    m.release('pose');
    expect(m.freeAt('pose')).toBe(Date.now() + 60_000);
    await vi.advanceTimersByTimeAsync(50_000);
    await m.acquire('pose', 'p', POSE, 0, gpu.start('x', 1));
    expect(m.freeAt('pose')).toBe(Date.now() + 60_000); // 在用：至少还要这么久
    m.release('pose');
    await vi.advanceTimersByTimeAsync(59_000);
    expect(a.dispose).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(a.dispose).toHaveBeenCalledOnce();
    expect(m.loaded('pose')).toBe(false);
    expect(m.freeAt('pose')).toBeNull();
    // 指定空闲时间（0 = 马上关）
    const b = await m.acquire('pose', 'p', POSE, 0, gpu.start('pose', 1.2 * GB));
    m.release('pose', 0);
    await vi.advanceTimersByTimeAsync(0);
    expect(b.dispose).toHaveBeenCalledOnce();
  });

  it('两个任务同时要：一个一个决定，不会都以为放得下', async () => {
    // 剩 4.4 GB：识别（3.3）、姿势（1.8）只放得下一个，都在用、谁也关不掉
    const gpu = fakeGpu(8 * GB, 3.6 * GB);
    const m = make(gpu.probe);
    const r = await Promise.allSettled([
      m.acquire('tagger', 't', TAGGER, 0, gpu.start('tagger', 2.7 * GB)),
      m.acquire('pose', 'p', POSE, 0, gpu.start('pose', 1.2 * GB)),
    ]);
    expect(r.map((x) => x.status)).toEqual(['fulfilled', 'rejected']);
  });

  it('fitsNow：不关别的就放得下吗', async () => {
    const gpu = fakeGpu(8 * GB, 4 * GB);
    const m = make(gpu.probe);
    expect(await m.fitsNow(POSE, 0)).toBe(true);
    await m.acquire('tagger', 't', TAGGER, 0, gpu.start('tagger', 2.7 * GB));
    expect(await m.fitsNow(POSE, 0)).toBe(false);
    expect(await m.fitsNow(POSE, null)).toBe(true);
  });

  it('closeAll 关掉全部、关掉读显存的', async () => {
    const gpu = fakeGpu(16 * GB, 6 * GB);
    const m = make(gpu.probe);
    const a = await m.acquire('tagger', 't', TAGGER, 0, gpu.start('tagger', 1));
    const b = await m.acquire('pose', 'p', POSE, 0, gpu.start('pose', 1));
    await m.closeAll();
    expect(a.dispose).toHaveBeenCalledOnce();
    expect(b.dispose).toHaveBeenCalledOnce();
    expect(gpu.probe.close).toHaveBeenCalledOnce();
  });

  it('预留：16 GB 以上的卡 700 MB，别的 600 MB（ComfyUI 的数）', () => {
    expect(reserveBytes(16 * GB)).toBe(700 * MB);
    expect(reserveBytes(8 * GB)).toBe(600 * MB);
  });
});

describe('pickAdapter', () => {
  const line = JSON.stringify([
    { index: 0, name: 'RTX', total: 16 * GB, used: 6 * GB, software: false },
    { index: 1, name: 'Basic Render', total: 0, used: 0, software: true },
    { index: 2, name: 'iGPU', total: 512 * MB, used: -1, software: false },
  ]);
  it('按 DirectML 的序号挑卡；软件卡、计数器读不到的、不存在的是 null', () => {
    expect(pickAdapter(line, 0)).toEqual({ total: 16 * GB, used: 6 * GB });
    expect(pickAdapter(line, 1)).toBeNull();
    expect(pickAdapter(line, 2)).toBeNull();
    expect(pickAdapter(line, 3)).toBeNull();
    expect(pickAdapter('not json', 0)).toBeNull();
    expect(pickAdapter('{}', 0)).toBeNull();
  });
  it('虚拟显示器把真卡又列了一遍（没有计数器）：用同名同显存那块真卡的读数；一样的卡不止一块就分不清', () => {
    const rtx = { name: 'NVIDIA GeForce RTX 5070 Ti', vendor: 4318, total: 16 * GB, software: false };
    const rows = [
      { index: 0, ...rtx, used: -1 },
      { index: 1, name: 'Intel(R) UHD Graphics 770', vendor: 32902, total: 128 * MB, used: 0, software: false },
      { index: 2, ...rtx, used: 5.4 * GB },
    ];
    expect(pickAdapter(JSON.stringify(rows), 0)).toEqual({ total: 16 * GB, used: 5.4 * GB });
    expect(pickAdapter(JSON.stringify(rows), 2)).toEqual({ total: 16 * GB, used: 5.4 * GB });
    expect(pickAdapter(JSON.stringify([...rows, { index: 3, ...rtx, used: 1 * GB }]), 0)).toBeNull();
  });
});
