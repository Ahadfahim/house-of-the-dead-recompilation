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
$env:JAVA_HOME = Join-Path $resolvedToolkit 'tools\Temurin-25.0.4.1\jdk-25.0.4.1+1'
$env:GHIDRA_HOME = Join-Path $resolvedToolkit 'tools\Ghidra-12.2\ghidra_12.2_PUBLIC'
if (-not (Test-Path -LiteralPath (Join-Path $env:JAVA_HOME 'bin\java.exe')) -or
    -not (Test-Path -LiteralPath (Join-Path $env:GHIDRA_HOME 'support\analyzeHeadless.bat'))) { throw 'Run Install-AnalysisTools.ps1 to add Ghidra and JDK 25 first.' }
$commandPaths = @(
    (Join-Path $resolvedToolkit 'tools\bin'), $resolvedSdk,
    (Join-Path $env:JAVA_HOME 'bin'),
    (Join-Path $resolvedToolkit 'tools\x64dbg-2026.05.27\release\x64'),
    (Join-Path $resolvedToolkit 'tools\dnSpyEx-6.6.0')
)
$env:PATH = ($commandPaths -join [IO.Path]::PathSeparator) + [IO.Path]::PathSeparator + $env:PATH
Write-Output "Toolkit active in this PowerShell process: $resolvedToolkit"
Write-Output 'Commands: dotnet, ilspycmd, java, x64dbg, dnSpy. Use scripts/Invoke-Ghidra.ps1 for Ghidra. Environment changes apply only to this process.'
