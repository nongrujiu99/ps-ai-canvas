param([string]$OutputRoot)

$ErrorActionPreference = 'Stop'
$workspace = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
if (-not $OutputRoot) { $OutputRoot = Join-Path $workspace 'dist' }
$output = [IO.Path]::GetFullPath((Join-Path $OutputRoot 'uxp\org.studio.aiimg.uxp'))
$prefix = $workspace.TrimEnd('\') + '\'
if (-not $output.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { throw 'Output must stay within the workspace.' }
if (Test-Path -LiteralPath $output) { Remove-Item -LiteralPath $output -Recurse -Force }
New-Item -ItemType Directory -Force -Path $output | Out-Null

# 同 CEP：清单必须覆盖 src/main.js 里 require 的每一个本地模块。原来漏了
# theme.js / blend-presets.js / compare-view.js——UXP 是 CommonJS，缺一个直接抛
# 「Cannot find module」，比 CEP 那句静默失效更容易发现，但同样是打包才暴露。
$files = @(
  'manifest.json', 'index.html', 'css\panel.css',
  'icons\icon-dark.png', 'icons\icon-dark@2x.png', 'icons\icon-dark-hover.png', 'icons\icon-light.png', 'icons\icon-light@2x.png', 'icons\icon-light-hover.png',
  'src\theme.js', 'src\blend-presets.js', 'src\compare-view.js',
  'src\main.js', 'src\panel.js', 'src\channel-view.js', 'src\photoshop-host.js', 'src\imaging-adapter.js', 'src\work-area.js', 'src\expansion-layout.js', 'src\service-client.js'
)
foreach ($relative in $files) {
  $source = Join-Path $workspace (Join-Path 'hosts\uxp' $relative)
  if (-not (Test-Path -LiteralPath $source)) { throw "Missing UXP source: $relative" }
  $target = Join-Path $output $relative
  New-Item -ItemType Directory -Force -Path (Split-Path $target -Parent) | Out-Null
  Copy-Item -LiteralPath $source -Destination $target
}
Write-Output $output
