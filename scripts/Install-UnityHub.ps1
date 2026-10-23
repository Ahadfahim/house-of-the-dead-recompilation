param([string]$ToolkitRoot = 'C:\#Generals\game-porting-toolkit', [switch]$DownloadOnly)
$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath($ToolkitRoot)
$version = '3.22.4'
$url = 'https://public-cdn.cloud.unity3d.com/hub/prod/3.22.4/UnityHubSetup-3.22.4-x64.exe'
# SHA-512 from the official Hub latest.yml on 2026-10-23.
$sha512Base64 = 'JOUWPEVPvW+ayUWYkyklJp5YS1mTId02NnWyEKOxoMkcbxtX8bg/j/46XZmzX/A33pg7N7IPWavQESIjwjAjcg=='
$expected = [BitConverter]::ToString([Convert]::FromBase64String($sha512Base64)).Replace('-', '')
$installerPath = Join-Path $root ('downloads\UnityHubSetup-'+$version+'-x64.exe')
$hubRoot = Join-Path $root ('tools\UnityHub-'+$version)
$hubExecutable = Join-Path $hubRoot 'Unity Hub.exe'
New-Item -ItemType Directory -Path (Join-Path $root 'downloads'),(Join-Path $root 'manifests') -Force | Out-Null
if (-not (Test-Path -LiteralPath $installerPath)) {
    & curl.exe --fail --location --retry 3 --silent --show-error --output ($installerPath+'.partial') $url
    if ($LASTEXITCODE -ne 0) { throw 'Unity Hub download failed.' }
    Move-Item -LiteralPath ($installerPath+'.partial') -Destination $installerPath
}
if ((Get-FileHash -LiteralPath $installerPath -Algorithm SHA512).Hash -ne $expected) { throw 'Unity Hub publisher checksum mismatch.' }
$signature = Get-AuthenticodeSignature -LiteralPath $installerPath
if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'Unity Technologies') { throw 'Unity Hub installer publisher signature invalid.' }
if (-not $DownloadOnly -and -not (Test-Path -LiteralPath $hubExecutable)) {
    $installer = Start-Process -FilePath $installerPath -ArgumentList @('/S',('/D='+$hubRoot)) -WindowStyle Hidden -PassThru
    $installer.WaitForExit()
    if ($installer.ExitCode -ne 0 -or -not (Test-Path -LiteralPath $hubExecutable)) { throw "Unity Hub installation incomplete (exit $($installer.ExitCode)); inspect Windows installer state." }
}
[pscustomobject]@{version=$version;source=$url;file=$installerPath;sha512=$expected;signature='Valid';publisher=$signature.SignerCertificate.Subject;installed=(Test-Path -LiteralPath $hubExecutable);executable=$hubExecutable;activation='user handles sign-in and license; no paid subscription purchased'} | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $root 'manifests\unity-hub-installation.json') -Encoding utf8
Write-Output "Verified Unity Hub $version. Installed: $(Test-Path -LiteralPath $hubExecutable). Sign-in is handled by the user."
