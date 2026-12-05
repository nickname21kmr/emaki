using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

// 显卡显存（services/inference/gpuMemory.ts 用 PowerShell 的 Add-Type 编译它，常驻一个进程按行问）：
// - DXGI 列出显卡（序号和 DirectML 的 deviceId 一致，onnxruntime 按 EnumAdapters1 的序号选卡）和每块的专用显存总量；
// - 性能计数器 GPU Adapter Memory\Dedicated Usage 是整块卡所有进程正在用的（任务管理器里的「专用 GPU 内存」，什么牌子的卡都有）。
//   DXGI 的 QueryVideoMemoryInfo 只给本进程的用量和系统给的预算（实测 16 GB 的卡预算 15.97 GB，不扣别的程序在用的），所以不用它判断剩多少。
// 计数器第一次初始化要 1～6 秒，之后每次读几毫秒：所以常驻，不每次新开。
public static class EmakiGpuMemory {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct AdapterDesc1 {
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string Description;
    public uint VendorId, DeviceId, SubSysId, Revision;
    public UIntPtr DedicatedVideoMemory, DedicatedSystemMemory, SharedSystemMemory;
    public uint LuidLow; public int LuidHigh;
    public uint Flags;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct VideoMemoryInfo { public ulong Budget, CurrentUsage, AvailableForReservation, CurrentReservation; }

  [ComImport, Guid("770aae78-f26f-4dba-a829-253c83d1b387"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IFactory1 {
    void SetPrivateData(); void SetPrivateDataInterface(); void GetPrivateData(); void GetParent();
    void EnumAdapters(); void MakeWindowAssociation(); void GetWindowAssociation(); void CreateSwapChain(); void CreateSoftwareAdapter();
    [PreserveSig] int EnumAdapters1(uint index, [MarshalAs(UnmanagedType.Interface)] out IAdapter1 adapter);
  }
  [ComImport, Guid("29038f61-3839-4626-91fd-086879011a05"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAdapter1 {
    void SetPrivateData(); void SetPrivateDataInterface(); void GetPrivateData(); void GetParent();
    void EnumOutputs(); void GetDesc(); void CheckInterfaceSupport();
    [PreserveSig] int GetDesc1(out AdapterDesc1 desc);
  }
  [ComImport, Guid("645967A4-1392-4310-A798-8053CE3E93FD"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAdapter3 {
    void SetPrivateData(); void SetPrivateDataInterface(); void GetPrivateData(); void GetParent();
    void EnumOutputs(); void GetDesc(); void CheckInterfaceSupport();
    void GetDesc1(); void GetDesc2();
    void RegisterHardwareContentProtectionTeardownStatusEvent(); void UnregisterHardwareContentProtectionTeardownStatus();
    [PreserveSig] int QueryVideoMemoryInfo(uint nodeIndex, int segmentGroup, out VideoMemoryInfo info);
  }
  [DllImport("dxgi.dll")]
  static extern int CreateDXGIFactory1(ref Guid riid, [MarshalAs(UnmanagedType.Interface)] out IFactory1 factory);

  static string Q(string s) { return "\"" + s.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\""; }

  /** 每块显卡一个 JSON 对象（数组，一行）：index、name、vendor、luid、total（专用显存）、used（整块卡在用的，读不到是 -1）、budget（本进程的预算，只作参考）、software */
  public static string Query() {
    Guid iid = new Guid("770aae78-f26f-4dba-a829-253c83d1b387");
    IFactory1 f;
    int hr = CreateDXGIFactory1(ref iid, out f);
    if (hr != 0) throw new Exception("CreateDXGIFactory1 0x" + hr.ToString("X8"));
    string[] instances = new string[0];
    try { instances = new PerformanceCounterCategory("GPU Adapter Memory").GetInstanceNames(); } catch { }
    StringBuilder sb = new StringBuilder("[");
    for (uint i = 0; ; i++) {
      IAdapter1 a;
      if (f.EnumAdapters1(i, out a) != 0) break;
      AdapterDesc1 d;
      a.GetDesc1(out d);
      string luid = string.Format("luid_0x{0:X8}_0x{1:X8}", d.LuidHigh, d.LuidLow);
      long used = -1;
      foreach (string inst in instances) {
        if (!inst.StartsWith(luid, StringComparison.OrdinalIgnoreCase)) continue;
        using (PerformanceCounter c = new PerformanceCounter("GPU Adapter Memory", "Dedicated Usage", inst, true)) {
          used = (used < 0 ? 0 : used) + c.RawValue;
        }
      }
      ulong budget = 0;
      IAdapter3 a3 = a as IAdapter3;
      if (a3 != null) { VideoMemoryInfo m; if (a3.QueryVideoMemoryInfo(0, 0, out m) == 0) budget = m.Budget; }
      if (i > 0) sb.Append(',');
      sb.Append("{\"index\":").Append(i).Append(",\"name\":").Append(Q(d.Description))
        .Append(",\"vendor\":").Append(d.VendorId).Append(",\"luid\":").Append(Q(luid))
        .Append(",\"total\":").Append(d.DedicatedVideoMemory.ToUInt64()).Append(",\"used\":").Append(used)
        .Append(",\"budget\":").Append(budget).Append(",\"software\":").Append((d.Flags & 2) != 0 ? "true" : "false").Append('}');
      Marshal.ReleaseComObject(a);
    }
    Marshal.ReleaseComObject(f);
    return sb.Append(']').ToString();
  }
}
