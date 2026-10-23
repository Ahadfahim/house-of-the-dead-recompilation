param(
    [string]$ToolkitRoot = 'C:\#Generals\game-porting-toolkit',
    [switch]$DownloadOnly,
    [ValidateSet('2020.3.6f1','2020.3.49f1')][string]$EditorVersion = '2020.3.6f1',
    [switch]$EditorOnly
)
$ErrorActionPreference = 'Stop'
$version = $EditorVersion
$revision = @{ '2020.3.6f1'='338bb68529b2'; '2020.3.49f1'='18249dd5551b' }[$version]
$root = [IO.Path]::GetFullPath($ToolkitRoot)
$editorRoot = Join-Path $root ('tools\Unity-' + $version)
$downloads = Join-Path $root 'downloads'
$manifests = Join-Path $root 'manifests'
New-Item -ItemType Directory -Path $downloads,$manifests -Force | Out-Null
$release = Invoke-RestMethod -Uri ('https://services.api.unity.com/unity/editor/release/v1/releases?version='+$version+'&platform=WINDOWS&architecture=X86_64&limit=1')
$release | ConvertTo-Json -Depth 30 | Set-Content -LiteralPath (Join-Path $manifests ('unity-editor-release-'+$version+'.json')) -Encoding utf8
$download = @($release.results | Where-Object version -eq $version)[0].downloads | Where-Object { $_.platform -eq 'WINDOWS' -and $_.architecture -eq 'X86_64' } | Select-Object -First 1
if ($null -eq $download) { throw 'No exact matching Windows editor release in official metadata.' }
$packages = @($download)
if (-not $EditorOnly) { $packages += @($download.modules | Where-Object id -eq 'webgl') }
if ($packages.Count -ne $(if ($EditorOnly) { 1 } else { 2 })) { throw 'Expected requested editor/module metadata.' }
$records = @()
foreach ($package in $packages) {
    if ($package.url -notlike ('https://download.unity3d.com/download_unity/'+$revision+'/*')) { throw 'Unexpected publisher/revision in editor package URL.' }
    $archive = Join-Path $downloads ([IO.Path]::GetFileName(([Uri]$package.url).AbsolutePath))
    if (-not (Test-Path -LiteralPath $archive)) {
        Write-Output ('Downloading Unity component: ' + [IO.Path]::GetFileName($archive))
        & curl.exe --fail --location --retry 3 --silent --show-error --output ($archive+'.partial') $package.url
        if ($LASTEXITCODE -ne 0) { throw 'Unity component download failed; partial file retained.' }
        Move-Item -LiteralPath ($archive+'.partial') -Destination $archive
    }
    if ($package.integrity -notlike 'md5-*') { throw 'Unrecognized publisher integrity format.' }
    $expectedMd5 = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($package.integrity.Substring(4)))
    if ($expectedMd5 -notmatch '^[a-fA-F0-9]{32}$' -or (Get-FileHash -LiteralPath $archive -Algorithm MD5).Hash -ne $expectedMd5) { throw 'Unity publisher checksum mismatch.' }
    $signature = Get-AuthenticodeSignature -LiteralPath $archive
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'Unity Technologies') { throw "Unity installer signature not trusted: $($signature.Status)" }
    $records += [pscustomobject]@{file=$archive;source=$package.url;publisherMd5=$expectedMd5;sha256=(Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash;signature=$signature.Status.ToString();signer=$signature.SignerCertificate.Subject}
}
$installationFile = if ($version -eq '2020.3.6f1') { 'unity-editor-installation.json' } else { 'unity-editor-patch-installation.json' }
[pscustomobject]@{version=$version;revision=$revision;editorDirectory=$editorRoot;packages=$records;installed=$false;webglRequested=(-not $EditorOnly)} | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath (Join-Path $manifests $installationFile) -Encoding utf8
if ($DownloadOnly) { Write-Output 'Verified Unity installers staged; installation not requested.'; return }
for ($index=0; $index -lt $records.Count; $index++) {
    $expectedEntry = if ($index -eq 0) { Join-Path $editorRoot 'Editor\Unity.exe' } else { Join-Path $editorRoot 'Editor\Data\PlaybackEngines\WebGLSupport\UnityEditor.WebGL.Extensions.dll' }
    if (-not (Test-Path -LiteralPath $expectedEntry)) {
        Write-Output ('Installing verified Unity component: ' + $records[$index].file)
        $installer = Start-Process -FilePath $records[$index].file -ArgumentList @('/S',('/D='+$editorRoot)) -WindowStyle Hidden -PassThru
        $installer.WaitForExit()
        if ($installer.ExitCode -ne 0) { throw "Unity installer exited with code $($installer.ExitCode). Inspect local installation." }
    }
    if (-not (Test-Path -LiteralPath $expectedEntry)) { throw "Unity component entry missing after installation: $expectedEntry" }
}
[pscustomobject]@{version=$version;revision=$revision;editorDirectory=$editorRoot;packages=$records;installed=$true;webglRequested=(-not $EditorOnly);licenseActivation='user handles account/license; not performed by script'} | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath (Join-Path $manifests $installationFile) -Encoding utf8
$components = if ($EditorOnly) { 'Editor' } else { 'Editor and WebGL support' }
Write-Output "Installed Unity $version $components at $editorRoot. Account/license activation remains separate."
