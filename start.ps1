$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
if (-not (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'node_modules'))) { npm install --no-fund --no-audit; if ($LASTEXITCODE -ne 0) { throw 'npm install 失败' } }
if (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'runtime\xiaohongshu-mcp-windows-compat.exe')) { & (Join-Path $PSScriptRoot 'scripts\start-mcp.ps1') }
npm start
