param([string]$ToolkitRoot = 'C:\#Generals\game-porting-toolkit')
$ErrorActionPreference = 'Stop'
$version = '1.0.0-beta.14'
$base = 'https://public-cdn.cloud.unity3d.com/hub/prod/cli/'
$root = [IO.Path]::GetFullPath($ToolkitRoot)
$cliDirectory = Join-Path $root ('tools\UnityCLI-'+$version)
$manifests = Join-Path $root 'manifests'
New-Item -ItemType Directory -Path $cliDirectory,$manifests -Force | Out-Null
$manifest = Invoke-RestMethod -Uri ($base+$version+'/latest.json')
if ($manifest.version -ne $version) { throw 'CLI publisher version mismatch.' }
$package = $manifest.binaries.'win32-x64'
if (-not $package -or $package.filename -notmatch '^[a-zA-Z0-9._-]+$' -or $package.sha256 -notmatch '^[a-fA-F0-9]{64}$') { throw 'Unexpected CLI package metadata.' }
$manifest | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath (Join-Path $manifests ('unity-cli-'+$version+'.json')) -Encoding utf8
$cli = Join-Path $cliDirectory 'unity.exe'
if (-not (Test-Path -LiteralPath $cli)) {
    $partial = $cli+'.partial'
    Invoke-WebRequest -Uri ($base+$version+'/'+$package.filename) -OutFile $partial
    if ((Get-FileHash -LiteralPath $partial -Algorithm SHA256).Hash -ne $package.sha256) { throw 'CLI publisher digest mismatch; partial retained.' }
    $signature = Get-AuthenticodeSignature -LiteralPath $partial
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'Unity Technologies') { throw 'CLI signature not trusted; partial retained.' }
    Move-Item -LiteralPath $partial -Destination $cli
}
if ((Get-FileHash -LiteralPath $cli -Algorithm SHA256).Hash -ne $package.sha256) { throw 'Installed CLI digest mismatch.' }
$signature = Get-AuthenticodeSignature -LiteralPath $cli
if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'Unity Technologies') { throw 'Installed CLI signature not trusted.' }
$actualVersion = & $cli --version
if ($LASTEXITCODE -ne 0 -or ($actualVersion | Out-String).Trim() -ne $version) { throw 'Installed CLI version check failed.' }
[pscustomobject]@{version=$version;executable=$cli;source=$base+$version+'/'+$package.filename;sha256=$package.sha256;signature=$signature.Status.ToString();installedUtc=[DateTime]::UtcNow.ToString('o');pathModified=$false;hubModified=$false} | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $manifests 'unity-cli-installation.json') -Encoding utf8
Write-Output "Verified Unity CLI $version installed at $cli. PATH and Hub files unchanged."
