<#
  dsh-judge-gate 安装 / 卸载。

  用法（在 cmd 里逐行跑）：
    powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1
    powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1 -Uninstall

  可选参数：
    -DshHome <路径>   默认读环境变量 DSH_HOME（桌面版自己会设）
    -Profile <名字>   默认 desktop
    -DryRun           只打印要做的事，不落盘

  它做三件事：把插件复制进 <profile>\node_modules\dsh-judge-gate；
  在 profile 的 package.json 里登记一条依赖与一个 bundle（改前先备份）；
  用自带的 check.cjs --selfcheck 验零件齐不齐。不需要 pnpm，不需要联网。
#>
[CmdletBinding()]
param(
  [string]$DshHome = $env:DSH_HOME,
  [string]$Profile = $env:DSH_PROFILE,
  [string]$Source = '',
  [switch]$Uninstall,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$Pkg = 'dsh-judge-gate'
# 拷贝范围用「反向排除」：整个插件目录搬过去，只留下不该带的。
# 以前是白名单（$Bundled），漏写一个文件就装出半个插件——2026-12-01 漏了 client.js，
# 宿主启动时 client-modules 找不到它，判定必需插件未激活，走致命恢复把 profile 里
# 四十多个插件全清成两个。白名单天生会漏，改成排除表就不会再有这一类问题。
$ExcludeDir  = @('data', 'node_modules', '.git', '.github')
$ExcludeFile = @('.gitattributes')
function Test-ExcludedPath([string]$n) {
  if ($ExcludeDir -contains $n) { return $true }
  if ($ExcludeFile -contains $n) { return $true }
  if ($n -like '*.bak' -or $n -like '*.bak-*' -or $n -like '*.bak.*') { return $true }
  return $false
}

function Write-Step([string]$n, [string]$m) { Write-Host ("STEP {0} {1}" -f $n, $m) }

if (-not $Profile) { $Profile = 'desktop' }

# 脚本自己所在的目录：-File 与 & 调用下 $PSScriptRoot 表现不一致，三条路依次认
if (-not $Source) {
  $cands = @($PSScriptRoot)
  if ($PSCommandPath) { $cands += (Split-Path -Parent $PSCommandPath) }
  if ($MyInvocation.MyCommand.Path) { $cands += (Split-Path -Parent $MyInvocation.MyCommand.Path) }
  foreach ($c in $cands) {
    if ($c -and (Test-Path -LiteralPath (Join-Path $c 'check.cjs'))) { $Source = $c; break }
  }
  if (-not $Source) { foreach ($c in $cands) { if ($c) { $Source = $c; break } } }
}
if (-not $Source) { throw '定位不到安装目录，请显式给 -Source "插件目录"。' }

if (-not $DshHome) {
  throw '找不到 DSH_HOME：先设环境变量，或显式给 -DshHome "<你的 dsh 家目录，通常形如 %APPDATA%\dsh>"。'
}

$profileDir = Join-Path (Join-Path $DshHome 'profiles') $Profile
$pjPath = Join-Path $profileDir 'package.json'
if (-not (Test-Path -LiteralPath $pjPath)) {
  throw "这个 profile 里没有 package.json：$pjPath（用 -DshHome / -Profile 指到对的地方）"
}
$nmDir = Join-Path $profileDir 'node_modules'
$target = Join-Path $nmDir $Pkg
$ts = Get-Date -Format 'yyyyMMdd-HHmmss'
Write-Step 1 "profile = $profileDir"

# ── package.json：行级插 / 删，其余格式一字不动 ────────────────────────
$raw = [IO.File]::ReadAllText($pjPath, [Text.Encoding]::UTF8)
$nl = if ($raw -match "`r`n") { "`r`n" } else { "`n" }
$lines = [Collections.Generic.List[string]]($raw -split "`r?`n")

function Save-Json([Collections.Generic.List[string]]$ls, [string]$path) {
  $text = ($ls -join $nl)
  $null = $text | ConvertFrom-Json          # 写回前先让解析器过一遍：坏 json 就地炸，不留半死的 profile
  [IO.File]::WriteAllText($path, $text, (New-Object Text.UTF8Encoding($false)))
}

# 按括号计数找某个键的取值范围（本文件是简单配置，不计字符串里的括号）
function Find-JsonBlock([Collections.Generic.List[string]]$ls, [string]$key) {
  for ($i = 0; $i -lt $ls.Count; $i++) {
    if ($ls[$i] -match ('^\s*"' + [regex]::Escape($key) + '"\s*:\s*([\{\[])(.*)$')) {
      $open = $Matches[1]
      $close = if ($open -eq '{') { '}' } else { ']' }
      $depth = 0
      $text = ''
      for ($j = $i; $j -lt $ls.Count; $j++) {
        $line = $ls[$j]
        if ($j -eq $i) {
          $iOp = $line.IndexOf($open)
          if ($iOp -lt 0) { return $null }   # 找不到开括号：形状认不出，交回上层（IndexOf 返回 -1 别当位置用）
          $line = $line.Substring($iOp)
        }
        foreach ($ch in $line.ToCharArray()) {
          if ($ch -eq $open) { $depth++ }
          elseif ($ch -eq $close) { $depth-- }
        }
        $text += $line
        if ($depth -le 0) { return @{ start = $i; end = $j; open = $open; close = $close; text = $text } }
      }
      return $null
    }
  }
  return $null
}

function Insert-BlockEntry([Collections.Generic.List[string]]$ls, $blk, [string]$entry) {
  $ind = ($ls[$blk.start] -replace '^(\s*).*', '$1')
  if ($blk.start -eq $blk.end) {
    # 一行写完的空块，例如 "bundles": []   —— 展开成多行再放条目
    $line = $ls[$blk.start]
    $iOpen = $line.IndexOf($blk.open)
    $iClose = $line.LastIndexOf($blk.close)
    if ($iOpen -lt 0 -or $iClose -le $iOpen) { return $false }   # 形状认不出就别猜着改
    $head = $line.Substring(0, $iOpen + 1)
    $inner = ''
    if ($iClose -gt $iOpen + 1) { $inner = $line.Substring($iOpen + 1, $iClose - $iOpen - 1) }
    $tail = $line.Substring($iClose + 1)
    $new = New-Object Collections.Generic.List[string]
    $new.Add($head)
    $new.Add($ind + '  ' + $entry)
    foreach ($e in ($inner -split ',')) {
      if ($e.Trim()) { $new.Add($ind + '  ' + $e.Trim()) }
    }
    # 最后一项不带逗号
    $last = $new[$new.Count - 1]
    $new[$new.Count - 1] = ($last -replace ',\s*$', '')
    $new.Add($ind + $blk.close + $tail)
    $ls.RemoveAt($blk.start)
    $ls.InsertRange($blk.start, [string[]]$new)
    return $true
  }
  $ind2 = $ind + '  '
  if ($blk.start + 1 -lt $ls.Count -and $ls[$blk.start + 1] -match '^(\s*)\S') { $ind2 = $Matches[1] }
  $ls.Insert($blk.start + 1, $ind2 + $entry + ',')
  return $true
}

# 单行 JSON 的兜底：在整段文本里按「键: {…}」就地插一条
function Add-InlineEntry([Collections.Generic.List[string]]$ls, [string]$key, [string]$entry) {
  $text = ($ls -join $nl)
  $pat = '"' + [regex]::Escape($key) + '"\s*:\s*([\{\[])([^\{\}\[\]]*)([\}\]])'
  $m = [regex]::Match($text, $pat)
  if (-not $m.Success) { return $false }
  $inner = $m.Groups[2].Value.Trim()
  if ($inner) { $inner = $inner + ', ' + $entry } else { $inner = $entry }
  $block = '"' + $key + '": ' + $m.Groups[1].Value + ' ' + $inner + ' ' + $m.Groups[3].Value
  $newText = $text.Substring(0, $m.Index) + $block + $text.Substring($m.Index + $m.Length)
  $ls.Clear()
  $ls.AddRange([string[]]($newText -split "`r?`n"))
  return $true
}

# 递归删除前先判联接：目标是 junction/符号链接就只摘链接，不进真目录（错误库 L115 / 判据 J11）
function Remove-DirSafe([string]$path) {
  if (-not (Test-Path -LiteralPath $path)) { return '不存在，跳过' }
  $it = Get-Item -LiteralPath $path -Force
  $isLink = (([int]$it.Attributes -band [int][IO.FileAttributes]::ReparsePoint) -ne 0) -or [bool]$it.LinkType
  if ($isLink) {
    # 只摘链接本身：junction 的 Delete() 不会跟随进入指向的真实目录
    $it.Delete()
    return '目标是联接，只摘了链接（指向的真目录没动）'
  }
  Remove-Item -LiteralPath $path -Recurse -Force
  return '目录已删'
}

if ($Uninstall) {
  Write-Step 2 "卸载目标 $target"
  if ($DryRun) {
    Write-Step 3 '干跑：会删目录，并删掉 package.json 里的依赖行与 bundles 行'
    Write-Step 4 '干跑结束，什么都没改'
    return
  }
  $bak = "$pjPath.bak-judge-gate-$ts"
  Copy-Item -LiteralPath $pjPath -Destination $bak -Force
  Write-Step 3 "备份 $bak"
  if (Test-Path -LiteralPath $target) {
    Write-Step 4 (Remove-DirSafe $target)
  } else {
    Write-Step 4 '目录本来就不在'
  }
  $n = 0
  for ($i = $lines.Count - 1; $i -ge 0; $i--) {
    if ($lines[$i] -match ('^\s*"' + $Pkg + '"\s*:')) { $lines.RemoveAt($i); $n++; continue }
    if ($lines[$i] -match ('^\s*"' + $Pkg + '"\s*,?\s*$')) { $lines.RemoveAt($i); $n++; continue }
    if ($lines[$i] -match ('^(\s*)"[^"]+"\s*:\s*\[' + [regex]::Escape('"' + $Pkg + '"') + '\s*\]\s*,?\s*$')) {
      $lines[$i] = $Matches[1] + '"bundles": []'
      $n++
      continue
    }
  }
  # 行级没清干净的（单行 JSON 之类）走文本级清理，再修掉可能剩下的逗号
  $txt = ($lines -join $nl)
  if ($txt -match [regex]::Escape('"' + $Pkg + '"')) {
    $txt = [regex]::Replace($txt, '(\r?\n)?[ \t]*"' + $Pkg + '"\s*:\s*"[^"]*"\s*,?', '')
    $txt = [regex]::Replace($txt, '(\r?\n)?[ \t]*"' + $Pkg + '"\s*,?', '')
  }
  $txt = [regex]::Replace($txt, ',\s*([\}\]])', '$1')
  $lines.Clear()
  $lines.AddRange([string[]]($txt -split "`r?`n"))
  Save-Json $lines $pjPath
  Write-Step 5 "package.json 已改，删掉 $n 行 / 文本级残留一并清理（备份可回滚）"
  Write-Step 6 '完全退出 DSH（含托盘）再打开，就不再加载本插件'
  return
}

# ── 安装 ────────────────────────────────────────────────────────────────
$srcItems = @(Get-ChildItem -LiteralPath $Source -Force | Where-Object { -not (Test-ExcludedPath $_.Name) })
# 装之前先确认宿主会检查的那几样在源里：缺了当场停，别装出半个插件
$pjSrcText = if (Test-Path -LiteralPath (Join-Path $Source 'package.json')) { [IO.File]::ReadAllText((Join-Path $Source 'package.json'), [Text.Encoding]::UTF8) } else { '' }
$MustHave = @('index.js', 'check.cjs', 'package.json')
if ($pjSrcText -match '"client"\s*:') { $MustHave += 'client.js' }
foreach ($m in $MustHave) {
  if (-not (Test-Path -LiteralPath (Join-Path $Source $m))) { throw "安装源不全，缺 $m（在 $Source 下）" }
}
$fileSpec = (Resolve-Path -LiteralPath $Source).Path -replace '\\', '/'
Write-Step 2 "源 $Source"

if ($DryRun) {
  Write-Step 3 "干跑：会整目录复制 $($srcItems.Count) 项到 $target（排除 data / node_modules / .git / *.bak）"
  Write-Step 4 '干跑结束，什么都没改'
  return
}

$bak = "$pjPath.bak-judge-gate-$ts"
Copy-Item -LiteralPath $pjPath -Destination $bak -Force
Write-Step 3 "备份 $bak"
# 只留最近 3 个备份：每次装都攒一个同名 .bak，profile 目录里越堆越多（2026-12-01 实测）
$oldBaks = @(Get-ChildItem -LiteralPath (Split-Path -Parent $pjPath) -Filter ((Split-Path -Leaf $pjPath) + '.bak-judge-gate-*') -ErrorAction SilentlyContinue |
  Sort-Object LastWriteTime -Descending | Select-Object -Skip 3)
foreach ($ob in $oldBaks) { Remove-Item -LiteralPath $ob.FullName -Force -ErrorAction SilentlyContinue }
if ($oldBaks.Count) { Write-Step 3 "清掉 $($oldBaks.Count) 个更旧的备份，只留最近 3 个" }

New-Item -ItemType Directory -Force -Path $nmDir | Out-Null
if (Test-Path -LiteralPath $target) { $null = Remove-DirSafe $target }
New-Item -ItemType Directory -Force -Path $target | Out-Null
foreach ($it in $srcItems) {
  Copy-Item -LiteralPath $it.FullName -Destination $target -Recurse -Force
}
Write-Step 4 ("已复制 {0} 项到 {1}" -f $srcItems.Count, $target)
# 目录是整块复制的，子目录里的历史备份（engine\*.bak-* 这类）会跟着进来，逐个清掉
$nestedBak = @(Get-ChildItem -LiteralPath $target -Recurse -File -Force -ErrorAction SilentlyContinue | Where-Object { Test-ExcludedPath $_.Name })
foreach ($nb in $nestedBak) { Remove-Item -LiteralPath $nb.FullName -Force -ErrorAction SilentlyContinue }
if ($nestedBak.Count) { Write-Step 4 ("清掉子目录里 {0} 个历史备份文件" -f $nestedBak.Count) }

# ── 判据清单的落点 ──────────────────────────────────────────────────
# 判据清单必须落在插件目录这一份里才算数：插件读的是自己的 data\judges-installed.json，
# 在克隆目录里装判据只会写进克隆目录那份，插件看不到。
New-Item -ItemType Directory -Force -Path (Join-Path $target 'data') | Out-Null
$srcList = Join-Path (Join-Path $Source 'data') 'judges-installed.json'
if (Test-Path -LiteralPath $srcList) {
  Copy-Item -LiteralPath $srcList -Destination (Join-Path $target 'data\judges-installed.json') -Force
  Write-Step 4 '已把源目录的判据清单抄进插件目录（data\judges-installed.json）'
}

# 依赖
$dep = Find-JsonBlock $lines 'dependencies'
$depEntry = '"' + $Pkg + '": "file:' + $fileSpec + '"'
if ($null -eq $dep) {
  # 单行 JSON 里 Find-JsonBlock 认不出块，第二次装会再插一条同名键（2026-12-01 实测：装两次就出现重复键）
  if ((($lines -join $nl)) -match ('"dependencies"\s*:\s*\{[^{}]*"' + [regex]::Escape($Pkg) + '"')) {
    Write-Step 5 '依赖已存在，不动'
  } elseif (Add-InlineEntry $lines 'dependencies' $depEntry) { Write-Step 5 '依赖已登记（单行 JSON）' }
  else { Write-Host 'WARN package.json 里没有 dependencies 块，跳过依赖登记（插件目录已就位，仍能加载）' }
} elseif ($dep.text -match [regex]::Escape('"' + $Pkg + '"')) {
  Write-Step 5 '依赖已存在，不动'
} else {
  $null = Insert-BlockEntry $lines $dep $depEntry
  Write-Step 5 "依赖已登记 file:$fileSpec"
}

# bundles
$bun = Find-JsonBlock $lines 'bundles'
if ($null -eq $bun) {
  # 2026-12-01：原来这里少了 else，登记成功的分支也会打印「没登记、要手工加」的 WARN，
  # 把装好的人吓回手工改（实测全新 profile 上复现）
  if ((($lines -join $nl)) -match ('"bundles"\s*:\s*\[[^\]]*"' + [regex]::Escape($Pkg) + '"')) {
    Write-Step 6 'bundle 已存在，不动'
  } elseif (Add-InlineEntry $lines 'bundles' ('"' + $Pkg + '"')) {
    Write-Step 6 'bundle 已登记（单行 JSON，dsh.profile.bundles）'
  } else {
    # 全新 profile 里连 bundles 键都没有（只有 "profile": {}）：往 dsh.profile 块里补一条，
    # 别让使用者回去手工改——2026-12-01 外部安装实测，全新 profile 上这一步必定落到这个分支
    # 「profile」常写在 "dsh":{"profile":{}} 这种单行里，Find-JsonBlock 只认行首的键，认不出这种情况，
    # 所以在整段文本上按 "profile": {…} 补一条（2026-12-01 实测：全新 profile 走的正是这条路）
    $added = $false
    $textAll = ($lines -join $nl)
    $pat2 = '("profile"\s*:\s*\{)([^{}]*)(\})'
    if ($textAll -match $pat2) {
      $inner = $Matches[2].Trim()
      $body = ' "bundles": [ "' + $Pkg + '" ] ' + $(if ($inner) { ', ' + $inner + ' ' } else { '' })
      $textAll = [regex]::Replace($textAll, $pat2, { param($m) $m.Groups[1].Value + $body + $m.Groups[3].Value })
      $lines.Clear()
      $lines.AddRange([string[]]($textAll -split "`r?`n"))
      $added = $true
    }
    if ($added) { Write-Step 6 'bundle 已登记（新建 dsh.profile.bundles）' }
    else { Write-Host 'WARN package.json 里没有 dsh.profile.bundles 块，bundle 没登记（插件不会自动加载）。下一步：打开 profile 的 package.json，手工把 "dsh-judge-gate" 加进 dsh.profile.bundles 数组' }
  }
} elseif ($bun.text -match [regex]::Escape('"' + $Pkg + '"')) {
  Write-Step 6 'bundle 已存在，不动'
} else {
  $null = Insert-BlockEntry $lines $bun ('"' + $Pkg + '"')
  Write-Step 6 'bundle 已登记'
}

Save-Json $lines $pjPath
$chk = [IO.File]::ReadAllText($pjPath, [Text.Encoding]::UTF8)
if (($chk -match [regex]::Escape('"' + $Pkg + '"')) -eq $false) { throw 'package.json 写回后找不到插件名，已中止' }

# ── 自检 ────────────────────────────────────────────────────────────────
function Find-NodeExe() {
  if ($env:DSH_NODE -and (Test-Path -LiteralPath $env:DSH_NODE)) { return $env:DSH_NODE }
  $c = Get-Command node -ErrorAction SilentlyContinue
  if ($c) { return $c.Source }
  $rel = @(
    'resources\runtime\primary-runtime\dependencies\node\bin\node.exe',
    'runtime\primary-runtime\dependencies\node\bin\node.exe',
    'tools\bin\node.exe'
  )
  $parent = Split-Path -Parent $DshHome
  $grand = Split-Path -Parent $parent
  $roots = @($DshHome)
  if ($parent) { $roots += $parent }
  if ($grand -and (Test-Path -LiteralPath $grand)) {
    $roots += $grand
    $roots += (Get-ChildItem -LiteralPath $grand -Directory -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName })
  }
  foreach ($r in $roots) {
    foreach ($x in $rel) {
      $fp = Join-Path $r $x
      if (Test-Path -LiteralPath $fp) { return $fp }
    }
  }
  return $null
}

$node = Find-NodeExe
if (-not $node) {
  Write-Step 7 '没找到 node，跳过自检（不影响安装）。有 node 后手动跑：node "<插件目录>\check.cjs" --selfcheck'
} else {
  Write-Step 7 "自检（$node）"
  & $node (Join-Path $target 'check.cjs') --selfcheck
  if ($LASTEXITCODE -ne 0) {
    throw "自检没过，安装不完整。package.json 备份在 $bak，删掉 $target 即可回滚。"
  }
}

Write-Step 8 '装好了。完全退出 DSH（含托盘）再打开，闸就挂上了。'

Write-Host '装判据要用插件目录里那份工具（写进插件自己的清单才算数，写进克隆目录的不算）：'
if ($node) { Write-Host ('  "{0}" "{1}" add core' -f $node, (Join-Path $target 'tools\judge-packs.cjs')) }
Write-Host '  装完再完全退出 DSH 重开一次，判据才生效'
Write-Host ''
Write-Host '验一句（这条会被拦）：'
if ($node) { Write-Host ('  "{0}" "{1}" pwsh "command=Out-File D:\a.ps1 -InputObject 中文"' -f $node, (Join-Path $target 'check.cjs')) } else { Write-Host ('  找到 node 后跑：node "{0}" pwsh "command=Out-File D:\a.ps1 -InputObject 中文"' -f (Join-Path $target 'check.cjs')) }
Write-Host '卸载：同一条命令加 -Uninstall'
