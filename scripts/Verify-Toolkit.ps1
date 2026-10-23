param([string]$ToolkitRoot = 'C:\#Generals\game-porting-toolkit')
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
$referenceManifest = Get-Content -LiteralPath (Join-Path $ToolkitRoot 'manifests\references.json') -Raw | ConvertFrom-Json
foreach ($reference in $referenceManifest.references) {
    $actualCommit = git -C $reference.path rev-parse HEAD
    if ($LASTEXITCODE -ne 0 -or $actualCommit -ne $reference.commit) { throw "Reference checkpoint changed: $($reference.repository)" }
}
[pscustomobject]@{checkedUtc=[DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ');sdk=$sdkVersion;ilspycmd=$cliVersion;assetRipper=$assetVersion;referenceCount=$referenceManifest.references.Count;packageHashes='passed';gameProcessing='not performed';bepInEx='staged only'} | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $ToolkitRoot 'manifests\verification.json') -Encoding utf8
Write-Output "PASS: $($referenceManifest.references.Count) pinned references; four publisher package hashes; SDK, ILSpyCmd, and AssetRipper version checks."
