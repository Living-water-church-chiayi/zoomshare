using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;

internal static class ZoomWindows {
    [StructLayout(LayoutKind.Sequential)]
    private struct Rect { public int Left, Top, Right, Bottom; }
    private delegate bool Visit(IntPtr hwnd, IntPtr data);
    [DllImport("user32.dll")] private static extern bool EnumWindows(Visit visit, IntPtr data);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern int GetWindowLong(IntPtr hwnd, int index);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out int pid);
    [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
    [DllImport("user32.dll")] private static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out int value, int size);

    private static string Sample() {
        if (GetAsyncKeyState(1) < 0) return "null"; // primary mouse button held
        var owners = new HashSet<int>();
        foreach (var name in new[] { "Zoom", "CptHost", "ZoomSharingHost" }) {
            foreach (var process in Process.GetProcessesByName(name)) {
                using (process) { owners.Add(process.Id); }
            }
        }
        if (owners.Count == 0) return "[]";
        var panels = new List<string>();
        bool ok = EnumWindows(delegate(IntPtr hwnd, IntPtr data) {
            int pid, cloaked;
            Rect r;
            GetWindowThreadProcessId(hwnd, out pid);
            if (!owners.Contains(pid) || !IsWindowVisible(hwnd) || IsIconic(hwnd)) return true;
            // GWL_EXSTYLE, WS_EX_TOPMOST and WS_EX_TOOLWINDOW. Exclude windows on other desktops.
            if ((GetWindowLong(hwnd, -20) & (8 | 128)) == 0 || !GetWindowRect(hwnd, out r)) return true;
            if (DwmGetWindowAttribute(hwnd, 14, out cloaked, sizeof(int)) == 0 && cloaked != 0) return true;
            panels.Add(String.Format("[{0},{1},{2},{3}]", r.Left, r.Top, r.Right - r.Left, r.Bottom - r.Top));
            return true;
        }, IntPtr.Zero);
        return ok ? "[" + String.Join(",", panels) + "]" : "null";
    }

    public static void Main() {
        // Return physical pixels. Electron converts using the matching display's scale.
        SetThreadDpiAwarenessContext(new IntPtr(-4));
        while (Console.ReadLine() != null) Console.WriteLine(Sample());
    }
}