[Console]::OutputEncoding = [Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'

# 把绿色包安装到当前用户的 CEP 扩展目录。
# runtime 和 service 一起搬过去，安装后就不再依赖解压目录——解压文件夹可以删。

$root = $PSScriptRoot
$target = Join-Path (Join-Path $env:APPDATA 'Adobe\CEP\extensions') 'org.studio.aiimg'

foreach ($required in @('extension\CSXS\manifest.xml', 'runtime\node.exe', 'service\src\main.js')) {
  if (-not (Test-Path -LiteralPath (Join-Path $root $required))) { throw "安装包不完整，缺少 $required。请重新解压后再试。" }
}

if (Get-Process -Name Photoshop -ErrorAction SilentlyContinue) {
  Write-Host '请先关闭 Photoshop 再安装——面板文件正被占用，覆盖会失败。' -ForegroundColor Yellow
  exit 1
}

New-Item -ItemType Directory -Force -Path (Join-Path $env:APPDATA 'Adobe\CEP\extensions') | Out-Null

# 如果之前用开发版软链接/目录联结挂过，先只删链接本身，绝不顺着链接把仓库源码覆盖掉。
if (Test-Path -LiteralPath $target) {
  $targetItem = Get-Item -LiteralPath $target -Force
  if ($targetItem.Attributes -band [IO.FileAttributes]::ReparsePoint) {
    [IO.Directory]::Delete($target, $false)
  }
}

# 覆盖前先停掉旧版从该目录拉起的后台本地服务，否则 runtime\node.exe 会被占用，
# 且旧服务继续常驻会导致「面板已升级、后端仍是旧版」的错配。
$runningServices = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($target, [StringComparison]::OrdinalIgnoreCase) -ge 0 }
foreach ($proc in $runningServices) {
  Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
}
if ($runningServices) { Start-Sleep -Milliseconds 300 }

New-Item -ItemType Directory -Force -Path $target | Out-Null

# 逐文件覆盖而不是先删目录：升级时能保留用户已经填好的东西，
# 也不会因为某个文件被占用就整个装不上。
# 注意：必须带 \* 通配符，否则目标目录已存在时 PowerShell Copy-Item 会套娃复制成
# service\service 和 runtime\runtime，导致旧版后端完全没被覆盖。
Copy-Item -Path (Join-Path $root 'extension\*') -Destination $target -Recurse -Force
foreach ($name in @('runtime', 'service')) {
  $subTarget = Join-Path $target $name
  New-Item -ItemType Directory -Force -Path $subTarget | Out-Null
  Copy-Item -Path (Join-Path $root "$name\*") -Destination $subTarget -Recurse -Force
  # 顺手清理旧版安装脚本遗留的套娃目录（service\service、runtime\runtime）
  $nested = Join-Path $subTarget $name
  if (Test-Path -LiteralPath $nested) {
    Remove-Item -LiteralPath $nested -Recurse -Force -ErrorAction SilentlyContinue
  }
}

# 相对路径：面板按扩展目录解析，换盘符、换机器都不用改。
$config = [ordered]@{
  node  = 'runtime\node.exe'
  entry = 'service\src\main.js'
  cwd   = 'service'
}
# 必须无 BOM：JSON.parse 遇到 BOM 会直接抛错，面板会当成「没有启动配置」。
[IO.File]::WriteAllText(
  (Join-Path $target 'service-path.json'),
  ($config | ConvertTo-Json -Compress),
  (New-Object System.Text.UTF8Encoding $false)
)

foreach ($version in 8..12) {
  $key = "HKCU:\Software\Adobe\CSXS.$version"
  New-Item -Path $key -Force | Out-Null
  New-ItemProperty -Path $key -Name PlayerDebugMode -PropertyType String -Value '1' -Force | Out-Null
}

Write-Host ''
Write-Host "已安装到：$target" -ForegroundColor Green
Write-Host ''
Write-Host '下一步：'
Write-Host '  1. 打开 Photoshop'
Write-Host '  2. 窗口 > 扩展 > AI 图像工坊'
Write-Host '  3. 首次使用点顶部状态条「本地服务未启动 · 点此启动」'
Write-Host '  4. 齿轮 > 图像渠道，填服务地址和 API Key（扩图还需要一块 FLUX 的 Key）'
Write-Host ''
Write-Host 'API Key 保存在 Windows 凭据管理器，按当前 Windows 用户加密，不会随文件夹拷贝。'
