param([switch]$Start)
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$runtimeDir = Join-Path $projectRoot 'runtime'
$binaryPath = Join-Path $runtimeDir 'xiaohongshu-mcp-windows-amd64.exe'
$expectedSha256 = '19e8b13418bb6e618951fcc0e8296abaab69688fbdc0a1320b68491d2292885e'
New-Item -ItemType Directory -Path $runtimeDir -Force | Out-Null
if (-not (Test-Path -LiteralPath $binaryPath)) {
    Write-Host '下载 xiaohongshu-mcp v2.7.4（官方 GitHub Release）…'
    Invoke-WebRequest -Uri 'https://github.com/xpzouying/xiaohongshu-mcp/releases/download/v2.7.4/xiaohongshu-mcp-windows-amd64.exe' -OutFile $binaryPath
}
$actualSha256 = (Get-FileHash -LiteralPath $binaryPath -Algorithm SHA256).Hash.ToLowerInvariant()
if ($actualSha256 -ne $expectedSha256) { throw 'MCP 文件 SHA256 与官方 Release 不一致，请检查下载文件。' }
Write-Host 'SHA256 校验通过。'
if ($Start) {
    $existing = Get-NetTCPConnection -LocalPort 18060 -State Listen -ErrorAction SilentlyContinue
    if ($existing) { Write-Host '18060 已有服务监听，将使用已有服务。'; exit 0 }
    $process = Start-Process -FilePath $binaryPath -ArgumentList @('-port', '127.0.0.1:18060') -WorkingDirectory $runtimeDir -WindowStyle Hidden -RedirectStandardOutput (Join-Path $runtimeDir 'mcp.stdout.log') -RedirectStandardError (Join-Path $runtimeDir 'mcp.stderr.log') -PassThru
    Set-Content -LiteralPath (Join-Path $runtimeDir 'mcp.pid') -Value $process.Id
    Write-Host "MCP 已在后台启动，PID: $($process.Id)。首次启动可能需要下载浏览器，请查看 runtime/mcp.stderr.log。"
}
