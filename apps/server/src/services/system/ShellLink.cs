// 读写快捷方式（.lnk），给开机启动用（autostart.ts 经 PowerShell 的 Add-Type 编译）。
// 不用 WScript.Shell 的 CreateShortcut：它按系统的 ANSI 代码页转路径和参数，装不下的字（英文系统上的中文、中文系统上的韩文）
// 保存时报错，或者悄悄变成「?」。这里直接用 IShellLinkW / IPersistFile，全程 Unicode。
using System;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Text;

public static class EmakiShellLink
{
    [ComImport, Guid("00021401-0000-0000-C000-000000000046")]
    private class CShellLink { }

    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("000214F9-0000-0000-C000-000000000046")]
    private interface IShellLinkW
    {
        void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszFile, int cch, IntPtr pfd, uint fFlags);
        void GetIDList(out IntPtr ppidl);
        void SetIDList(IntPtr pidl);
        void GetDescription([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszName, int cch);
        void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string pszName);
        void GetWorkingDirectory([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszDir, int cch);
        void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string pszDir);
        void GetArguments([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszArgs, int cch);
        void SetArguments([MarshalAs(UnmanagedType.LPWStr)] string pszArgs);
        void GetHotkey(out short pwHotkey);
        void SetHotkey(short wHotkey);
        void GetShowCmd(out int piShowCmd);
        void SetShowCmd(int iShowCmd);
        void GetIconLocation([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszIconPath, int cch, out int piIcon);
        void SetIconLocation([MarshalAs(UnmanagedType.LPWStr)] string pszIconPath, int iIcon);
        void SetRelativePath([MarshalAs(UnmanagedType.LPWStr)] string pszPathRel, uint dwReserved);
        void Resolve(IntPtr hwnd, uint fFlags);
        void SetPath([MarshalAs(UnmanagedType.LPWStr)] string pszFile);
    }

    /// <summary>建（或覆盖）一个快捷方式；showCmd 7 是最小化运行</summary>
    public static void Save(string path, string target, string args, string cwd, string icon, string description, int showCmd)
    {
        var link = (IShellLinkW)new CShellLink();
        link.SetPath(target);
        link.SetArguments(args);
        link.SetWorkingDirectory(cwd);
        link.SetShowCmd(showCmd);
        link.SetIconLocation(icon, 0);
        link.SetDescription(description);
        ((IPersistFile)link).Save(path, true);
    }

    /// <summary>读出目标和参数</summary>
    public static string[] Read(string path)
    {
        var link = (IShellLinkW)new CShellLink();
        ((IPersistFile)link).Load(path, 0);
        var target = new StringBuilder(32768);
        link.GetPath(target, target.Capacity, IntPtr.Zero, 0);
        var args = new StringBuilder(32768);
        link.GetArguments(args, args.Capacity);
        return new[] { target.ToString(), args.ToString() };
    }
}
