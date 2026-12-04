# Runtime dump of the 2026 client for RVA discovery (on-disk global-metadata.dat is filler).
# Reads the live RecRoom process: finds decrypted IL2CPP metadata (sanity AF 1B B1 FA) and
# copies the loaded GameAssembly image, then runs Il2CppDumper on both. Output: $env:OUT\dump
param([int]$ProcId)
$ErrorActionPreference = 'Continue'
$dst = "$env:OUT\dump"; New-Item -ItemType Directory $dst -Force | Out-Null
Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices; using System.IO; using System.Collections.Generic;
public static class MD {
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(int a, bool b, int c);
  [DllImport("kernel32.dll")] static extern bool ReadProcessMemory(IntPtr h, IntPtr a, byte[] b, IntPtr n, out IntPtr r);
  [DllImport("kernel32.dll")] static extern IntPtr VirtualQueryEx(IntPtr h, IntPtr a, out MBI m, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] public struct MBI { public IntPtr Base, AllocBase; public uint AllocProt; public IntPtr Size; public uint State, Protect, Type; }
  public static IntPtr H;
  public static void Open(int pid){ H = OpenProcess(0x0410, false, pid); if (H == IntPtr.Zero) throw new Exception("OpenProcess failed " + Marshal.GetLastWin32Error()); }
  public static byte[] Read(long addr, int len){ var b = new byte[len]; IntPtr r; ReadProcessMemory(H, (IntPtr)addr, b, (IntPtr)len, out r); return b; }
  // Copy [base, base+size) page-region by page-region; unreadable regions stay zero.
  public static void DumpRange(long b, long size, string path){
    using (var f = File.Create(path)) { f.SetLength(size); long a = b; MBI m;
      while (a < b + size) { if (VirtualQueryEx(H, (IntPtr)a, out m, (IntPtr)Marshal.SizeOf(typeof(MBI))) == IntPtr.Zero) break;
        long rend = Math.Min((long)m.Base + (long)m.Size, b + size);
        if (m.State == 0x1000 && (m.Protect & 0x101) == 0) { for (long p = a; p < rend; p += 0x100000) { int n = (int)Math.Min(0x100000, rend - p); var buf = new byte[n]; IntPtr r; ReadProcessMemory(H, (IntPtr)p, buf, (IntPtr)n, out r); f.Position = p - b; f.Write(buf, 0, n); } }
        a = rend; } } }
  // Find candidate metadata headers: AF 1B B1 FA + version 24..40 in committed private/mapped memory.
  public static List<long> FindMeta(){
    var res = new List<long>(); long a = 0x10000; MBI m;
    while (a < 0x7FFFFFFFFFFF && VirtualQueryEx(H, (IntPtr)a, out m, (IntPtr)Marshal.SizeOf(typeof(MBI))) != IntPtr.Zero) {
      long sz = (long)m.Size;
      if (m.State == 0x1000 && (m.Protect & 0x101) == 0 && (m.Protect & 0xEE) != 0 && sz >= 0x100000) {
        for (long p = (long)m.Base; p < (long)m.Base + sz; p += 0x1000000) { int n = (int)Math.Min(0x1000000, (long)m.Base + sz - p); var buf = new byte[n]; IntPtr r; if (!ReadProcessMemory(H, (IntPtr)p, buf, (IntPtr)n, out r)) continue;
          for (int i = 0; i + 8 <= (int)r; i += 4) { if (buf[i]==0xAF && buf[i+1]==0x1B && buf[i+2]==0xB1 && buf[i+3]==0xFA) { int v = BitConverter.ToInt32(buf, i+4); if (v >= 24 && v <= 40) res.Add(p + i); } } } }
      a = (long)m.Base + sz; }
    return res; }
}
"@
[MD]::Open($ProcId)
$p = Get-Process -Id $ProcId
$ga = $p.Modules | Where-Object { $_.ModuleName -eq 'GameAssembly.dll' } | Select-Object -First 1
$base = [int64]$ga.BaseAddress; $size = [int64]$ga.ModuleMemorySize
Write-Host ("GameAssembly base 0x{0:X} size 0x{1:X}" -f $base, $size)
[MD]::DumpRange($base, $size, "$dst\GameAssembly.mem.dll")
$c = [MD]::FindMeta()
Write-Host "metadata candidates: $($c.Count)"
$best = $null
foreach ($a in $c) {
  $h = [MD]::Read($a, 0x200); $v = [BitConverter]::ToInt32($h, 4)
  # header = sanity, version, then (offset,size) int32 pairs; total = max(offset+size)
  $tot = 0; for ($i = 8; $i + 8 -le 0x110; $i += 8) { $o = [BitConverter]::ToUInt32($h, $i); $s = [BitConverter]::ToUInt32($h, $i + 4); if ($o -lt 0x10000000 -and $s -lt 0x10000000) { $tot = [Math]::Max($tot, [int64]$o + $s) } }
  Write-Host ("  0x{0:X} v{1} total 0x{2:X}" -f $a, $v, $tot)
  if (-not $best -or $tot -gt $best.tot) { $best = @{ a = $a; tot = $tot; v = $v } }
}
if ($best -and $best.tot -gt 0x100000) {
  [MD]::DumpRange($best.a, $best.tot, "$dst\global-metadata.mem.dat")
  Write-Host ("dumped metadata v{0} {1} bytes" -f $best.v, $best.tot)
  curl.exe -sSL -o C:\d.zip https://github.com/Perfare/Il2CppDumper/releases/download/v6.7.46/Il2CppDumper-net6-win-v6.7.46.zip
  7z x C:\d.zip -oC:\dumper -y | Out-Null
  $cfg = Get-Content C:\dumper\config.json -Raw | ConvertFrom-Json; $cfg.RequireAnyKey = $false; $cfg.ForceDump = $true; $cfg | ConvertTo-Json | Set-Content C:\dumper\config.json
  New-Item -ItemType Directory "$dst\il2cpp" -Force | Out-Null
  ("{0:x}`n{0:x}`n" -f $base) | & C:\dumper\Il2CppDumper.exe "$dst\GameAssembly.mem.dll" "$dst\global-metadata.mem.dat" "$dst\il2cpp" 2>&1 | Tee-Object "$dst\dumper.txt"
  if (Test-Path "$dst\il2cpp\dump.cs") {
    Select-String -Path "$dst\il2cpp\dump.cs" -Pattern 'class Graphic |class TMP_Text |class Selectable ' | Select-Object -First 10 | ForEach-Object { $_.Line }
  }
} else { Write-Host "::warning::no decrypted metadata found in process memory" }
Remove-Item "$dst\GameAssembly.mem.dll" -ErrorAction SilentlyContinue   # 290 MB; RVAs come from dump.cs/script.json
