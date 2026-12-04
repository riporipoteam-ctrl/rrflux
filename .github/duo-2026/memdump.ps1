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
  // Metadata header magic is obfuscated on this build: find the allocation that holds the
  // metadata string table instead (image names are stored as plain NUL-terminated strings).
  public static List<long[]> FindAllocWith(byte[] pat){
    var res = new List<long[]>(); long a = 0x10000; MBI m;
    while (a < 0x7FFFFFFFFFFF && VirtualQueryEx(H, (IntPtr)a, out m, (IntPtr)Marshal.SizeOf(typeof(MBI))) != IntPtr.Zero) {
      long sz = (long)m.Size;
      if (m.State == 0x1000 && (m.Protect & 0x101) == 0 && sz >= 0x10000) {
        for (long p = (long)m.Base; p < (long)m.Base + sz; p += 0x1000000) { int n = (int)Math.Min(0x1000000, (long)m.Base + sz - p); var buf = new byte[n]; IntPtr r; if (!ReadProcessMemory(H, (IntPtr)p, buf, (IntPtr)n, out r)) continue;
          for (int i = 0; i + pat.Length <= (int)r; i++) { int k = 0; while (k < pat.Length && buf[i+k] == pat[k]) k++; if (k == pat.Length) { res.Add(new long[]{ p + i, (long)m.AllocBase, (long)m.Base, sz, m.Type }); i += pat.Length; } } } }
      a = (long)m.Base + sz; }
    return res; }
  public static long AllocSize(long allocBase){ long a = allocBase, tot = 0; MBI m;
    while (VirtualQueryEx(H, (IntPtr)a, out m, (IntPtr)Marshal.SizeOf(typeof(MBI))) != IntPtr.Zero && (long)m.AllocBase == allocBase) { tot += (long)m.Size; a = (long)m.Base + (long)m.Size; }
    return tot; }
}
"@
[MD]::Open($ProcId)
$p = Get-Process -Id $ProcId
$ga = $p.Modules | Where-Object { $_.ModuleName -eq 'GameAssembly.dll' } | Select-Object -First 1
$base = [int64]$ga.BaseAddress; $size = [int64]$ga.ModuleMemorySize
Write-Host ("GameAssembly base 0x{0:X} size 0x{1:X}" -f $base, $size)
[MD]::DumpRange($base, $size, "$dst\GameAssembly.mem.dll")
# UnityPlayer is packed on disk; the live image has the decrypted il2cpp API loader
# (name -> ApiTable slot) and the populated ApiTable at RVA 0x1E9D890.
$up = $p.Modules | Where-Object { $_.ModuleName -eq 'UnityPlayer.dll' } | Select-Object -First 1
$ubase = [int64]$up.BaseAddress
Write-Host ("UnityPlayer base 0x{0:X} size 0x{1:X}" -f $ubase, $up.ModuleMemorySize)
[MD]::DumpRange($ubase, [int64]$up.ModuleMemorySize, "$dst\UnityPlayer.mem.dll")
Compress-Archive -Path "$dst\UnityPlayer.mem.dll" -DestinationPath "$dst\UnityPlayer.mem.zip" -CompressionLevel Fastest
Remove-Item "$dst\UnityPlayer.mem.dll" -ErrorAction SilentlyContinue
("unityplayer {0:X}" -f $ubase) | Add-Content "$dst\gameassembly-base.txt"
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
# Fallback / evidence: allocations holding the metadata string table.
$pat = [Text.Encoding]::ASCII.GetBytes("UnityEngine.UI.dll`0")
$hits = [MD]::FindAllocWith($pat)
Write-Host "UnityEngine.UI.dll string hits: $($hits.Count)"
$seen = @{}
foreach ($h in $hits) {
  $ab = $h[1]; $asz = [MD]::AllocSize($ab)
  Write-Host ("  hit 0x{0:X} alloc 0x{1:X} allocSize 0x{2:X} regionType 0x{3:X}" -f $h[0], $ab, $asz, $h[4])
  if (-not $seen[$ab] -and $asz -ge 0x1000000 -and $asz -le 0x8000000 -and $ab -ne $base) {
    $seen[$ab] = 1
    [MD]::DumpRange($ab, $asz, ("$dst\alloc_{0:X}.bin" -f $ab))
    $hd = [MD]::Read($ab, 0x40); Write-Host ("    head: " + (($hd | ForEach-Object { $_.ToString('X2') }) -join ' '))
    ("{0:X} hit {1:X}" -f $ab, $h[0]) | Add-Content "$dst\allocs.txt"
  }
}
Compress-Archive -Path "$dst\GameAssembly.mem.dll" -DestinationPath "$dst\GameAssembly.mem.zip" -CompressionLevel Fastest
Remove-Item "$dst\GameAssembly.mem.dll" -ErrorAction SilentlyContinue
("base {0:X}" -f $base) | Add-Content "$dst\gameassembly-base.txt"
