param(
    [string]$ToolkitRoot = 'C:\#Generals\game-porting-toolkit',
    [switch]$RunGhidraSmoke,
    [string]$GhidraProjectRoot = (Join-Path $env:LOCALAPPDATA 'GamePortingToolkit\ghidra-projects')
)
$ErrorActionPreference = 'Stop'
& (Join-Path $PSScriptRoot 'Enter-Toolkit.ps1') -ToolkitRoot $ToolkitRoot
$lock = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'analysis-tools.lock.json') -Raw | ConvertFrom-Json
foreach ($package in $lock.packages) {
    $archive = Join-Path (Join-Path $ToolkitRoot 'downloads') $package.archive
    if ((Get-FileHash -LiteralPath $archive -Algorithm $package.algorithm).Hash -ne $package.hash) { throw "Package hash mismatch: $($package.name)" }
    $directory = Join-Path (Join-Path $ToolkitRoot 'tools') $package.directory
    if (-not (Test-Path -LiteralPath (Join-Path $directory '.toolkit-package.json'))) { throw "Package not extracted: $directory" }
}
$sdkVersion = & (Join-Path $env:DOTNET_ROOT 'dotnet.exe') --version
if ($LASTEXITCODE -ne 0 -or $sdkVersion -ne '10.0.402') { throw 'Unexpected local SDK version.' }
$cliVersion = & (Join-Path $ToolkitRoot 'tools\bin\ilspycmd.exe') --version
if ($LASTEXITCODE -ne 0 -or ($cliVersion -join "`n") -notmatch [regex]::Escape($lock.ilspycmdVersion)) { throw 'Unexpected ILSpyCmd version.' }
$assetVersion = & (Join-Path $ToolkitRoot 'tools\AssetRipper-2.0.0\AssetRipper.GUI.Free.exe') --headless --version
if ($LASTEXITCODE -ne 0) { throw 'AssetRipper version command failed.' }
$javaVersion = & (Join-Path $env:JAVA_HOME 'bin\java.exe') --version
if ($LASTEXITCODE -ne 0 -or ($javaVersion -join "`n") -notmatch '25\.0\.4\.1') { throw 'Unexpected local Java version.' }
$ghidraProperties = Get-Content -LiteralPath (Join-Path $env:GHIDRA_HOME 'Ghidra\application.properties') -Raw
if ($ghidraProperties -notmatch '(?m)^application.version=12\.2\s*$') { throw 'Unexpected Ghidra version.' }
$desktopExecutables = @(
    (Join-Path $ToolkitRoot 'tools\x64dbg-2026.05.27\release\x64\x64dbg.exe'),
    (Join-Path $ToolkitRoot 'tools\x64dbg-2026.05.27\release\x32\x32dbg.exe'),
    (Join-Path $ToolkitRoot 'tools\dnSpyEx-6.6.0\dnSpy.exe')
)
foreach ($executable in $desktopExecutables) {
    $stream = [IO.File]::OpenRead($executable)
    try {
        if ($stream.ReadByte() -ne 0x4d -or $stream.ReadByte() -ne 0x5a) { throw "Invalid executable header: $executable" }
    } finally { $stream.Dispose() }
}
$smokeDirectory = $null
$smokeManifest = Join-Path $ToolkitRoot 'manifests\ghidra-smoke.json'
if ($RunGhidraSmoke) {
    # Ghidra rejects '#' in project locations; the default toolkit path contains it.
    $resolvedProjectRoot = [IO.Path]::GetFullPath($GhidraProjectRoot)
    if ($resolvedProjectRoot -match '[#?]') { throw 'Choose a GhidraProjectRoot without # or ? characters.' }
    $smokeDirectory = Join-Path $resolvedProjectRoot ('smoke-' + [DateTime]::UtcNow.ToString('yyyyMMddTHHmmssfffZ'))
    New-Item -ItemType Directory -Path $smokeDirectory -Force | Out-Null
    $scriptLog = Join-Path $smokeDirectory 'script.log'
    & (Join-Path $PSScriptRoot 'Invoke-Ghidra.ps1') -ToolkitRoot $ToolkitRoot -Headless -GhidraArguments @(
        $smokeDirectory, 'ToolkitSmoke', '-import', (Join-Path $env:JAVA_HOME 'bin\java.exe'),
        '-analysisTimeoutPerFile', '90', '-max-cpu', '2',
        '-scriptPath', (Join-Path $PSScriptRoot 'ghidra'), '-postScript', 'ToolkitSmoke.java',
        '-scriptlog', $scriptLog, '-log', (Join-Path $smokeDirectory 'analysis.log')
    )
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $scriptLog) -or
        (Get-Content -LiteralPath $scriptLog -Raw) -notmatch 'TOOLKIT_SMOKE_PASS:') { throw "Ghidra native smoke test failed. Inspect $smokeDirectory" }
    [pscustomobject]@{checkedUtc=[DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ');ghidra='12.2';projectDirectory=$smokeDirectory;input=(Join-Path $env:JAVA_HOME 'bin\java.exe');inputHash=(Get-FileHash -LiteralPath (Join-Path $env:JAVA_HOME 'bin\java.exe') -Algorithm SHA256).Hash;result='native import/analysis/decompilation passed'} | ConvertTo-Json | Set-Content -LiteralPath $smokeManifest -Encoding utf8
} elseif (Test-Path -LiteralPath $smokeManifest) {
    $smokeDirectory = (Get-Content -LiteralPath $smokeManifest -Raw | ConvertFrom-Json).projectDirectory
}
$referenceManifest = Get-Content -LiteralPath (Join-Path $ToolkitRoot 'manifests\references.json') -Raw | ConvertFrom-Json
foreach ($reference in $referenceManifest.references) {
    $actualCommit = git -C $reference.path rev-parse HEAD
    if ($LASTEXITCODE -ne 0 -or $actualCommit -ne $reference.commit) { throw "Reference checkpoint changed: $($reference.repository)" }
}
[pscustomobject]@{checkedUtc=[DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ');sdk=$sdkVersion;ilspycmd=$cliVersion;assetRipper=$assetVersion;java=$javaVersion;ghidra='12.2';ghidraSmokeRunThisCheck=[bool]$RunGhidraSmoke;ghidraSmokeDirectory=$smokeDirectory;desktopExecutableHeaders='passed; GUI debugging not exercised';referenceCount=$referenceManifest.references.Count;packageCount=$lock.packages.Count;packageHashes='passed';gameProcessing='not performed';bepInEx='staged only'} | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $ToolkitRoot 'manifests\verification.json') -Encoding utf8
Write-Output "PASS: $($referenceManifest.references.Count) pinned references; $($lock.packages.Count) publisher package hashes; SDK, ILSpyCmd, AssetRipper, Java/Ghidra and desktop executable checks."
