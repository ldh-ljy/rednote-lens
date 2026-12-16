param([string]$BrowserPath = '')
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$runtimeDir = Join-Path $projectRoot 'runtime'
$binaryPath = Join-Path $runtimeDir 'xiaohongshu-mcp-windows-compat.exe'
if (Get-NetTCPConnection -LocalPort 18060 -State Listen -ErrorAction SilentlyContinue) { Write-Host '18060 已有服务监听，请在网页中检查 MCP 连接。'; exit 0 }
if (-not (Test-Path -LiteralPath $binaryPath)) { & (Join-Path $PSScriptRoot 'build-mcp-compat.ps1') -Start -BrowserPath $BrowserPath; exit }
if (-not $BrowserPath) {
    $BrowserPath = @('C:\Program Files\Google\Chrome\Application\chrome.exe', 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe') | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
}
if (-not $BrowserPath -or -not [System.IO.Path]::IsPathFullyQualified($BrowserPath) -or -not (Test-Path -LiteralPath $BrowserPath -PathType Leaf)) { throw '请使用 -BrowserPath 指定本机 Chrome 或 Edge 的完整路径' }
$process = Start-Process -FilePath $binaryPath -ArgumentList @('-port', '127.0.0.1:18060') -WorkingDirectory $runtimeDir -WindowStyle Hidden -Environment @{ REDNOTE_BROWSER_PATH = $BrowserPath } -RedirectStandardOutput (Join-Path $runtimeDir 'mcp-compat.stdout.log') -RedirectStandardError (Join-Path $runtimeDir 'mcp-compat.stderr.log') -PassThru
Set-Content -LiteralPath (Join-Path $runtimeDir 'mcp.pid') -Value $process.Id
Write-Host "小红书 MCP 已在后台启动，PID: $($process.Id)"
