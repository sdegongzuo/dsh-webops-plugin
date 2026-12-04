param(
  [Parameter(Mandatory)][string]$HarnessRoot,
  [Parameter(Mandatory)][string]$HarnessCommit,
  [Parameter(Mandatory)][string]$Stage,
  [Parameter(Mandatory)][string]$Out,
  [string]$Dotnet = 'dotnet'
)

$ErrorActionPreference = 'Stop'
$Stage = [IO.Path]::GetFullPath($Stage)
$Out = [IO.Path]::GetFullPath($Out)
if ((Test-Path -LiteralPath $Stage) -or (Test-Path -LiteralPath $Out)) {
  throw 'helper 的暂存目录和 ZIP 必须是新路径。'
}
if ($HarnessCommit -cnotmatch '^[a-f0-9]{40}$') { throw 'helper 需要完整的 Harness 源码提交 SHA。' }

function Invoke-Checked {
  param([string]$Command, [string[]]$Arguments)
  & $Command @Arguments
  if ($LASTEXITCODE -ne 0) { throw "$Command 失败，退出码 $LASTEXITCODE" }
}

$native = 'packages/experimental/cua-windows/native'
$sourceZip = Join-Path $Stage 'source.zip'
$source = Join-Path $Stage 'source'
$payload = Join-Path $Stage 'payload'
$tools = $PSScriptRoot
[IO.Directory]::CreateDirectory($Stage) | Out-Null
Invoke-Checked git @('-C', $HarnessRoot, 'archive', '--format=zip', "--output=$sourceZip", $HarnessCommit, 'LICENSE', $native)
Invoke-Checked python @((Join-Path $tools 'unzip-portable.py'), '--zip', $sourceZip, '--dir', $source)

# .NET 的临时文件、首次运行状态和 NuGet 缓存都放在本次构建目录。
$env:TEMP = $env:TMP = [IO.Directory]::CreateDirectory((Join-Path $Stage 'temp')).FullName
$env:DOTNET_CLI_HOME = Join-Path $Stage 'dotnet-home'
$env:NUGET_PACKAGES = Join-Path $Stage 'nuget'
$env:NUGET_HTTP_CACHE_PATH = Join-Path $Stage 'nuget-http'
$env:DOTNET_NOLOGO = '1'
$env:DOTNET_CLI_TELEMETRY_OPTOUT = '1'
$project = Join-Path $source "$native/entry/CuaWindows.csproj"
Invoke-Checked $Dotnet @('restore', $project, '--locked-mode')
Invoke-Checked $Dotnet @('publish', $project, '--no-restore', '--configuration', 'Release', '--runtime', 'win-x64', '--self-contained', 'true', '--output', $payload, '-p:EnableWindowsTargeting=true')

Copy-Item -LiteralPath (Join-Path $source 'LICENSE') -Destination (Join-Path $payload 'LICENSE-Harness.txt')
Set-Content -LiteralPath (Join-Path $payload 'harness-commit.txt') -Value $HarnessCommit -Encoding utf8
Invoke-Checked python @((Join-Path $tools 'zip-stage.py'), '--stage', $payload, '--out', $Out, '--level', '6', '--no-overwrite')

$check = Join-Path $Stage 'check'
Invoke-Checked python @((Join-Path $tools 'unzip-portable.py'), '--zip', $Out, '--dir', $check)
$exe = Join-Path $check 'dsh-cua-windows.exe'
$runtimeKey = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant()
# 省略运行模式，确认解压后的托管入口已加载并校验自身哈希，无需启动共享进程。
$diagnostic = & $exe --runtime-key $runtimeKey --connect-timeout-ms 1000 2>&1
if ($LASTEXITCODE -ne -1 -or [string]$diagnostic -ne 'INVALID_ARGUMENT: The helper must be launched by the dsh Windows provider') {
  throw "解压后的 Windows helper 启动自检失败：$diagnostic"
}
Write-Host 'Windows helper 解压与启动自检通过。'
