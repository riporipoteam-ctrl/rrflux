# Force-push $env:OUT (shots + logs) to ci/duo-2026-out-p<N> so they're readable without
# downloading the artifact. Needs GH_TOKEN (the job's github.token, contents: write).
$b = "ci/duo-2026-out-p$env:PLAYER"
$w = "D:\pub"
if (Test-Path $w) { Remove-Item $w -Recurse -Force }
New-Item -ItemType Directory $w -Force | Out-Null
Copy-Item "$env:OUT\*" $w -Recurse -Force
Get-ChildItem $w -Recurse -File | Where-Object { $_.Length -gt 40MB } | Remove-Item -Force
Push-Location $w
try {
  git init -q -b $b
  git -c user.name=ci -c user.email=ci@users.noreply.github.com add -A
  git -c user.name=ci -c user.email=ci@users.noreply.github.com commit -q -m "duo2026 p$env:PLAYER run $env:GITHUB_RUN_ID $(Get-Date -Format o)"
  git push -q -f "https://x-access-token:$env:GH_TOKEN@github.com/$env:GITHUB_REPOSITORY.git" "HEAD:refs/heads/$b" 2>&1 | Write-Host
  Write-Host "published to $b"
} finally { Pop-Location }
