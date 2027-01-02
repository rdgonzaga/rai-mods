# Waits until the terminal pane that process $From runs in is the active pane of the front Windows Terminal
# window, because `wt split-pane` always splits that one. Prints "waiting" if it isn't yet, then "here".
# Prints "unknown" when the pane can't be found. Ends without "here" when the pane's process is gone.
param([int]$From, [int]$Waiter)
$out = New-Object IO.StreamWriter([Console]::OpenStandardOutput()); $out.AutoFlush = $true
try {
  Add-Type @'
using System; using System.Text; using System.Runtime.InteropServices;
public static class Pane {
  [DllImport("kernel32.dll")] public static extern bool FreeConsole();
  [DllImport("kernel32.dll")] public static extern bool AttachConsole(uint pid);
  [DllImport("kernel32.dll")] static extern IntPtr GetConsoleWindow();
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern uint GetConsoleTitleW(StringBuilder s, uint n);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern bool SetConsoleTitleW(string s);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flag);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindowExW(IntPtr parent, IntPtr after, string cls, string name);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  const string WT = "CASCADIA_HOSTING_WINDOW_CLASS";
  public static string Title() { var s = new StringBuilder(1024); GetConsoleTitleW(s, 1024); return s.ToString(); }
  public static string Text(IntPtr h) { var s = new StringBuilder(1024); GetWindowTextW(h, s, 1024); return s.ToString(); }
  // The Terminal window that owns the attached console, or zero
  public static IntPtr Owner() {
    var h = GetAncestor(GetConsoleWindow(), 3); var s = new StringBuilder(64); GetClassNameW(h, s, 64);
    return s.ToString() == WT ? h : IntPtr.Zero;
  }
  // FindWindowEx goes front to back, so the first match is the Terminal window used last
  public static IntPtr Front() { return FindWindowExW(IntPtr.Zero, IntPtr.Zero, WT, null); }
}
'@
  $parent = @{}
  Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId | ForEach-Object { $parent[[int]$_.ProcessId] = [int]$_.ParentProcessId }
  $window = [IntPtr]::Zero; $shell = $From
  for ($i = 0; $i -lt 20 -and $shell; $i++) {
    [void][Pane]::FreeConsole()
    if ([Pane]::AttachConsole($shell)) { $window = [Pane]::Owner(); if ($window -ne [IntPtr]::Zero) { break } }
    $shell = $parent[$shell]
  }
  if ($window -eq [IntPtr]::Zero) { $out.WriteLine('unknown'); exit }

  # A window shows the title of its active pane. Two tabs can share a title, so a match is checked by
  # adding an invisible character to ours and looking for it on the window.
  function Test-Active {
    $window = [Pane]::Owner() # a tab can be dragged to another window
    $title = [Pane]::Title()
    if ($window -ne [Pane]::Front() -or [Pane]::Text($window).Trim() -ne $title.Trim()) { return $false }
    $mark = [string][char]0x200B
    [void][Pane]::SetConsoleTitleW($title + $mark)
    $seen = $false
    for ($i = 0; $i -lt 20 -and -not $seen; $i++) { Start-Sleep -Milliseconds 20; $seen = [Pane]::Text($window).Contains($mark) }
    if ([Pane]::Title().Contains($mark)) { [void][Pane]::SetConsoleTitleW($title) }
    return $seen
  }
  $told = $false
  while (-not (Test-Active)) {
    if (-not $told) { $out.WriteLine('waiting'); $told = $true }
    Start-Sleep -Milliseconds 300
    if (-not (Get-Process -Id $shell -ErrorAction SilentlyContinue) -or -not (Get-Process -Id $Waiter -ErrorAction SilentlyContinue)) { exit }
  }
  $out.WriteLine('here')
} catch { $out.WriteLine('unknown') }
