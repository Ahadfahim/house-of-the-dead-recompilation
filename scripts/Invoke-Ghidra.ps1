param(
    [string]$ToolkitRoot = 'C:\#Generals\game-porting-toolkit',
    [switch]$Headless,
    [string[]]$GhidraArguments = @()
)
$ErrorActionPreference = 'Stop'
& (Join-Path $PSScriptRoot 'Enter-Toolkit.ps1') -ToolkitRoot $ToolkitRoot
$javaExecutable = Join-Path $env:JAVA_HOME 'bin\java.exe'
$launchSupport = Join-Path $env:GHIDRA_HOME 'support\LaunchSupport.jar'
# Read official platform-specific VM settings, bypassing cmd.exe AutoRun hooks.
$vmArguments = @(& $javaExecutable -cp $launchSupport LaunchSupport $env:GHIDRA_HOME -vmargs)
if ($LASTEXITCODE -ne 0) { throw 'Unable to read Ghidra launch settings.' }
$localState = Join-Path ([IO.Path]::GetFullPath($ToolkitRoot)) 'ghidra-user'
$vmArguments += @(
    ('-Dapplication.settingsdir=' + (Join-Path $localState 'settings')),
    ('-Dapplication.cachedir=' + (Join-Path $localState 'cache')),
    ('-Dapplication.tempdir=' + (Join-Path $localState 'temp')),
    '-Xmx2G'
)
$applicationClass = 'ghidra.GhidraRun'
if ($Headless) {
    $applicationClass = 'ghidra.app.util.headless.AnalyzeHeadless'
    $vmArguments += @('-XX:ParallelGCThreads=2', '-XX:CICompilerCount=2')
}
$javaArguments = $vmArguments + @('-cp', (Join-Path $env:GHIDRA_HOME 'Ghidra\Framework\Utility\lib\Utility.jar'), 'ghidra.Ghidra', $applicationClass) + $GhidraArguments
& $javaExecutable @javaArguments
if ($LASTEXITCODE -ne 0) { throw "Ghidra exited with code $LASTEXITCODE" }
