param([string]$ToolkitRoot = 'C:\#Generals\game-porting-toolkit')
$ErrorActionPreference = 'Stop'
$resolvedToolkit = [IO.Path]::GetFullPath($ToolkitRoot)
$resolvedSdk = Join-Path $resolvedToolkit 'tools\dotnet-10.0.402'
if (-not (Test-Path -LiteralPath (Join-Path $resolvedSdk 'dotnet.exe'))) { throw 'Run Install-AnalysisTools.ps1 first.' }
$env:GAME_PORTING_HOME = $resolvedToolkit
$env:DOTNET_ROOT = $resolvedSdk
$env:DOTNET_CLI_HOME = Join-Path $resolvedToolkit '.dotnet-home'
$env:DOTNET_CLI_TELEMETRY_OPTOUT = '1'
$env:DOTNET_NOLOGO = '1'
$env:PATH = (Join-Path $resolvedToolkit 'tools\bin') + [IO.Path]::PathSeparator + $resolvedSdk + [IO.Path]::PathSeparator + $env:PATH
Write-Output "Toolkit active in this PowerShell process: $resolvedToolkit"
Write-Output 'Commands: dotnet, ilspycmd. No system/user PATH or game files were changed.'
