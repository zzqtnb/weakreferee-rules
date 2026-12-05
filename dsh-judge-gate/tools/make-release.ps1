# 打包发布件：robocopy 排除本机产物 + 四件事自检
# 用法：powershell -NoProfile -ExecutionPolicy Bypass -File tools\make-release.ps1 [-OutDir <目录>] [-KeepStaging]
param(
  [string]$OutDir = '',
  [switch]$KeepStaging
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$pkg  = Join-Path $root 'package.json'
if (-not (Test-Path $pkg)) { throw "找不到 package.json：$pkg" }

$version = (Get-Content $pkg -Raw -Encoding UTF8 | ConvertFrom-Json).version
if (-not $version) { throw 'package.json 里读不到 version' }

Write-Host "== 1/4 版本三处核对（package.json / README / CHANGELOG）"
$readme    = Join-Path (Split-Path -Parent $root) 'README.md'
$changelog = Join-Path $root 'CHANGELOG.md'
$bad = @()
if ((Test-Path $readme) -and -not (Select-String -Path $readme -Pattern ("当前 v" + [regex]::Escape($version)) -Quiet)) {
  $bad += "README.md 里没有『当前 v$version』"
}
if ((Test-Path $changelog) -and -not (Select-String -Path $changelog -Pattern ("^## " + [regex]::Escape($version)) -Quiet)) {
  $bad += "CHANGELOG.md 里没有『## $version』小节"
}
if ($bad.Count -gt 0) {
  $bad | ForEach-Object { Write-Host "   FAIL $_" }
  throw '版本三处不一致，先改齐再打包'
}
Write-Host "   OK 三处都是 $version"

Write-Host "== 2/4 复制（排除本机产物）"
if (-not $OutDir) { $OutDir = Join-Path $env:TEMP ("rel-" + $version + "-" + (Get-Date -Format 'yyyyMMddHHmmss')) }
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$stage = Join-Path $OutDir 'dsh-judge-gate'
if (Test-Path $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }

$rc = & robocopy.exe $root $stage /E /NFL /NDL /NJH /NJS /NP `
  /XD data node_modules .git .github _tmp `
  /XF '*.bak' '*.bak-*' '*.bak.*' mine.json .gitattributes
if ($LASTEXITCODE -ge 8) { throw "robocopy 失败，退出码 $LASTEXITCODE" }
Write-Host ("   复制完成，退出码 " + $LASTEXITCODE)

Write-Host "== 3/4 压缩"
$zip = Join-Path $OutDir ("weakreferee-" + $version + "-installer.zip")
if (Test-Path $zip) { Remove-Item -LiteralPath $zip -Force }
Compress-Archive -Path $stage -DestinationPath $zip -CompressionLevel Optimal
Write-Host ("   " + $zip)

Write-Host "== 4/4 自检（四件事）"
Add-Type -AssemblyName System.IO.Compression.FileSystem
$z = [System.IO.Compression.ZipFile]::OpenRead($zip)
$names = @($z.Entries | Where-Object { $_.Name -ne '' } | ForEach-Object { $_.FullName -replace '\\','/' })
$z.Dispose()
$count = $names.Count
$baks  = @($names | Where-Object { $_ -match '(?i)\.bak' })
$mine  = @($names | Where-Object { $_ -match '(?i)/tests/mine\.json$' })
$must  = @('dsh-judge-gate/index.js','dsh-judge-gate/check.cjs','dsh-judge-gate/package.json','dsh-judge-gate/client.js','dsh-judge-gate/install.ps1','dsh-judge-gate/rules/manifest.json')
$missing = @($must | Where-Object { $names -notcontains $_ })
$sha = (Get-FileHash $zip -Algorithm SHA256).Hash.ToLower()
$size = (Get-Item $zip).Length

Write-Host ("   条目数 : " + $count)
Write-Host ("   备份文件: " + $baks.Count)
Write-Host ("   本机用例: " + $mine.Count)
Write-Host ("   必备文件: " + $(if ($missing.Count) { '缺 ' + ($missing -join ', ') } else { '齐' }))
Write-Host ("   字节   : " + $size)
Write-Host ("   sha256 : " + $sha)

$fail = @()
if ($baks.Count -gt 0)    { $fail += '包里有 *.bak*' }
if ($mine.Count -gt 0)    { $fail += '包里带了 tests/mine.json' }
if ($missing.Count -gt 0) { $fail += ('缺必备文件：' + ($missing -join ', ')) }
if ($count -lt 60)        { $fail += ('条目数偏少：' + $count) }
if ($fail.Count -gt 0) {
  $fail | ForEach-Object { Write-Host "   FAIL $_" }
  throw '打包自检不通过'
}

if (-not $KeepStaging) { Remove-Item -LiteralPath $stage -Recurse -Force }
Write-Host ''
Write-Host "打包通过：$zip"
Write-Host "上传后要用这行核远端资产 digest 是否等于 $sha"
