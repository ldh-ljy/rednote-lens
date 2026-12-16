param([switch]$Start, [string]$GoProxy = 'https://goproxy.cn|https://proxy.golang.org|direct', [string]$BrowserPath = '')
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$runtimeDir = Join-Path $projectRoot 'runtime'
$goBin = Join-Path $runtimeDir 'toolchain\go\bin\go.exe'
$gofmtBin = Join-Path $runtimeDir 'toolchain\go\bin\gofmt.exe'
$sourceDir = Join-Path $runtimeDir 'source\xiaohongshu-mcp-2.7.4'
$libraryDir = Join-Path $runtimeDir 'compat\headless-browser'
$compatBinary = Join-Path $runtimeDir 'xiaohongshu-mcp-windows-compat.exe'

# 使用独立便携工具链，不修改系统 PATH 或全局 Go 配置。
if (-not (Test-Path -LiteralPath $goBin)) {
    $goZip = Join-Path $runtimeDir 'go1.27.4.windows-amd64.zip'
    New-Item -ItemType Directory -Path $runtimeDir -Force | Out-Null
    Invoke-WebRequest -Uri 'https://go.dev/dl/go1.27.4.windows-amd64.zip' -OutFile $goZip
    if ((Get-FileHash -LiteralPath $goZip -Algorithm SHA256).Hash.ToLowerInvariant() -ne '178ab98950ac69ab25069307dc6ade79f3816e414cce95b4da166a115cde1e7e') { throw 'Go 工具链 SHA256 不一致' }
    Expand-Archive -LiteralPath $goZip -DestinationPath (Join-Path $runtimeDir 'toolchain') -Force
}
if (-not (Test-Path -LiteralPath $sourceDir)) {
    $sourceZip = Join-Path $runtimeDir 'mcp-source-v2.7.4.zip'
    Invoke-WebRequest -Uri 'https://github.com/xpzouying/xiaohongshu-mcp/archive/refs/tags/v2.7.4.zip' -OutFile $sourceZip
    Expand-Archive -LiteralPath $sourceZip -DestinationPath (Join-Path $runtimeDir 'source') -Force
}

Push-Location -LiteralPath $sourceDir
$previousGoProxy = $env:GOPROXY
$env:GOPROXY = $GoProxy
try {
    if (-not (Test-Path -LiteralPath '.git')) { git init -b compat/windows-launcher | Out-Null }
    if (-not (Test-Path -LiteralPath $libraryDir)) {
        $moduleInfo = & $goBin mod download -json github.com/xpzouying/headless_browser@v0.4.0
        if ($LASTEXITCODE -ne 0) { Write-Output $moduleInfo; throw '下载浏览器依赖失败' }
        $module = ($moduleInfo -join "`n") | ConvertFrom-Json
        New-Item -ItemType Directory -Path (Split-Path -Parent $libraryDir) -Force | Out-Null
        Copy-Item -LiteralPath $module.Dir -Destination $libraryDir -Recurse
    }
    $libraryFile = Join-Path $libraryDir 'headless_browser.go'
    Set-ItemProperty -LiteralPath $libraryFile -Name IsReadOnly -Value $false
    $code = Get-Content -LiteralPath $libraryFile -Raw
    $marker = '// Windows 直接启动浏览器，避免调用被安全软件拦截的进程清理辅助程序。'
    if (-not $code.Contains($marker)) {
        $needle = 'url := l.MustLaunch()'
        if (-not $code.Contains($needle)) { throw '依赖源码已变化，拒绝自动修改' }
        $replacement = "$marker`n`tif runtime.GOOS == `"windows`" {`n`t`tl.Leakless(false)`n`t}`n`n`t$needle"
        [System.IO.File]::WriteAllText($libraryFile, $code.Replace($needle, $replacement), [System.Text.UTF8Encoding]::new($false))
    }
    $code = Get-Content -LiteralPath $libraryFile -Raw
    $code = [regex]::Replace($code, 'Headless\(cfg\.Headless\)\.\r?\n\s*Set\("--no-sandbox"\)', 'Headless(cfg.Headless)')
    [System.IO.File]::WriteAllText($libraryFile, $code, [System.Text.UTF8Encoding]::new($false))
    & $gofmtBin -w $libraryFile
    if ($LASTEXITCODE -ne 0) { throw 'gofmt 失败' }
    # 本地兼容版本允许显式指定已安装的浏览器，使用独立临时配置，不读取用户日常浏览器资料。
    $downloadFile = Join-Path $sourceDir 'browser\browser_download.go'
    $downloadCode = Get-Content -LiteralPath $downloadFile -Raw
    if (-not $downloadCode.Contains('REDNOTE_BROWSER_PATH')) {
        $functionHeader = 'func EnsureBrowser() (string, error) {'
        $override = @'
func EnsureBrowser() (string, error) {
	// 本地兼容版只接受显式指定的绝对路径，路径不存在时拒绝静默回退。
	if custom := os.Getenv("REDNOTE_BROWSER_PATH"); custom != "" {
		if !filepath.IsAbs(custom) { return "", fmt.Errorf("浏览器路径必须为绝对路径") }
		info, err := os.Stat(custom)
		if err != nil || info.IsDir() { return "", fmt.Errorf("指定的浏览器文件不可用: %s", custom) }
		return filepath.Clean(custom), nil
	}
'@
        if (-not $downloadCode.Contains($functionHeader)) { throw '浏览器入口源码已变化' }
        [System.IO.File]::WriteAllText($downloadFile, $downloadCode.Replace($functionHeader, $override), [System.Text.UTF8Encoding]::new($false))
    }
    $browserFile = Join-Path $sourceDir 'browser\browser.go'
    $browserCode = Get-Content -LiteralPath $browserFile -Raw
    # 兼容版本使用普通浏览器，不启用专用指纹参数或 JS 伪装。
    $browserCode = $browserCode.Replace('headless_browser.WithFingerprint(""),', '')
    $browserCode = $browserCode.Replace('headless_browser.WithExtraFlags(map[string]string{"fingerprint-brand": "Chrome"}),', '')
    [System.IO.File]::WriteAllText($browserFile, $browserCode, [System.Text.UTF8Encoding]::new($false))
    & $gofmtBin -w $downloadFile $browserFile
    if ($LASTEXITCODE -ne 0) { throw '浏览器源码 gofmt 失败' }
    & $goBin mod edit "-replace=github.com/xpzouying/headless_browser=$libraryDir"
    if ($LASTEXITCODE -ne 0) { throw '设置本地模块替换失败' }
    & $goBin test ./browser
    if ($LASTEXITCODE -ne 0) { throw '浏览器模块测试失败' }
    & $goBin build -trimpath -ldflags '-X main.version=v2.7.4-local-windows-compat' -o $compatBinary .
    if ($LASTEXITCODE -ne 0) { throw 'MCP 编译失败' }
    Get-FileHash -LiteralPath $compatBinary -Algorithm SHA256
} finally { $env:GOPROXY = $previousGoProxy; Pop-Location }

if ($Start) {
    $existing = Get-NetTCPConnection -LocalPort 18060 -State Listen -ErrorAction SilentlyContinue
    if ($existing) { throw '18060 已有服务，请核对并停止本项目旧 MCP 后再运行兼容版本' }
    if (-not $BrowserPath) {
        $BrowserPath = @('C:\Program Files\Google\Chrome\Application\chrome.exe', 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe') | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
    }
    if (-not $BrowserPath -or -not [System.IO.Path]::IsPathFullyQualified($BrowserPath) -or -not (Test-Path -LiteralPath $BrowserPath -PathType Leaf)) { throw '请通过 -BrowserPath 指定本机已安装的 Chrome 或 Edge 完整路径' }
    $process = Start-Process -FilePath $compatBinary -ArgumentList @('-port', '127.0.0.1:18060') -WorkingDirectory $runtimeDir -WindowStyle Hidden -Environment @{ REDNOTE_BROWSER_PATH = $BrowserPath } -RedirectStandardOutput (Join-Path $runtimeDir 'mcp-compat.stdout.log') -RedirectStandardError (Join-Path $runtimeDir 'mcp-compat.stderr.log') -PassThru
    Set-Content -LiteralPath (Join-Path $runtimeDir 'mcp.pid') -Value $process.Id
    Write-Host "兼容版本 MCP 已启动，PID: $($process.Id)"
}
