/**
 * 读显卡的显存（运行模型的统一管理用，residency.ts）：整块卡一共多少、现在所有程序一共用了多少。
 *
 * 只在 Windows 上读：DirectML 的卡什么牌子都有，不能假设有 NVIDIA 的工具。做法和任务管理器一样——
 * DXGI 列出显卡和专用显存总量，性能计数器 GPU Adapter Memory\Dedicated Usage 是整块卡在用的（GpuMemory.cs）。
 * 计数器第一次初始化要 1～6 秒（2026-12-05 在 RTX 5070 Ti 上量过），之后每次几毫秒：所以起一个 PowerShell 常驻着按行问，
 * 一段时间没人问就关掉。读不到（别的系统、计数器坏了、超时）返回 null：调用方就不判断显存，只按空闲时间关模型。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export interface GpuMemory {
  /** 专用显存总量（字节） */
  total: number;
  /** 整块卡所有程序现在一共用了多少（字节） */
  used: number;
}

export interface GpuMemoryProbe {
  /** 第 adapter 块卡（DirectML 的 deviceId）；读不到是 null */
  read(adapter: number): Promise<GpuMemory | null>;
  close(): void;
}

interface AdapterRow {
  index: number;
  name?: string;
  vendor?: number;
  total: number;
  used: number;
  software: boolean;
}

/**
 * 一行 JSON → 第 adapter 块卡（总量 0、计数器读不到的当读不到）。
 * 虚拟显示器（向日葵这类远程软件的 IDD）会把真卡再列一遍：名字、显存都一样，LUID 不同、没有计数器
 * （2026-12-05 在用户电脑上看到 5070 Ti 列了两遍，DirectML 的 0 号是包着的那个）。这时用同名同显存的那块真卡的读数；
 * 有两块以上一样的卡分不清，当读不到
 */
export function pickAdapter(line: string, adapter: number): GpuMemory | null {
  let rows: AdapterRow[];
  try {
    rows = JSON.parse(line) as AdapterRow[];
  } catch {
    return null;
  }
  if (!Array.isArray(rows)) return null;
  const a = rows.find((r) => r.index === adapter);
  if (!a || a.software || !(a.total > 0)) return null;
  if (a.used >= 0) return { total: a.total, used: a.used };
  const same = rows.filter((r) => r !== a && !r.software && r.used >= 0 && r.total === a.total && r.name === a.name && r.vendor === a.vendor);
  return same.length === 1 ? { total: a.total, used: same[0]!.used } : null;
}

const QUERY_TIMEOUT = 15_000;

/** Windows 上的实现：常驻一个 PowerShell，idleMs 没人问就关；出错、超时就关掉，下次重开 */
export class WindowsGpuMemory implements GpuMemoryProbe {
  private ps: ChildProcessWithoutNullStreams | null = null;
  private waiting: ((line: string | null) => void)[] = [];
  private idle: NodeJS.Timeout | null = null;
  /** 连着出错就不再试（比如计数器被系统禁用了），免得每次加载模型都白等 */
  private failures = 0;

  constructor(private readonly o: { idleMs?: number; log?: (m: string) => void } = {}) {}

  private start(): ChildProcessWithoutNullStreams {
    const cs = fileURLToPath(new URL('./GpuMemory.cs', import.meta.url)).replace(/'/g, "''");
    const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '-'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    ps.stdin.write(`[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\nAdd-Type -LiteralPath '${cs}'\n`);
    createInterface({ input: ps.stdout }).on('line', (l) => {
      if (l.startsWith('[')) this.waiting.shift()?.(l);
    });
    ps.stderr.on('data', () => {});
    ps.on('exit', () => {
      if (this.ps === ps) this.ps = null;
      for (const w of this.waiting.splice(0)) w(null);
    });
    ps.on('error', () => {});
    return ps;
  }

  read(adapter: number): Promise<GpuMemory | null> {
    if (this.failures >= 3) return Promise.resolve(null);
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => this.close(), this.o.idleMs ?? 5 * 60_000);
    this.idle.unref();
    const ps = (this.ps ??= this.start());
    return new Promise((resolve) => {
      // 超时：关掉（等着的都按读不到算，记一次出错），下次重开
      const timer = setTimeout(() => {
        this.o.log?.('读显存超时，这次不判断显存');
        this.close();
      }, QUERY_TIMEOUT);
      this.waiting.push((line) => {
        clearTimeout(timer);
        const r = line === null ? null : pickAdapter(line, adapter);
        if (line === null) this.failures++;
        else this.failures = 0;
        resolve(r);
      });
      ps.stdin.write('[Console]::Out.WriteLine([EmakiGpuMemory]::Query())\n');
    });
  }

  close(): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    const ps = this.ps;
    this.ps = null;
    if (ps) {
      ps.stdin.end();
      ps.kill();
    }
    for (const w of this.waiting.splice(0)) w(null);
  }
}

/** 这台机器上用哪个：只有 Windows 读得到 */
export function defaultGpuMemoryProbe(log?: (m: string) => void): GpuMemoryProbe | null {
  return process.platform === 'win32' ? new WindowsGpuMemory({ log }) : null;
}
