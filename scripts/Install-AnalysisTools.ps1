param([string]$ToolkitRoot = 'C:\#Generals\game-porting-toolkit')
$ErrorActionPreference = 'Stop'
$toolkitPath = [IO.Path]::GetFullPath($ToolkitRoot)
$projectPath = [IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
if ($toolkitPath -eq $projectPath -or $toolkitPath.StartsWith($projectPath + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Toolkit must live outside source repository.' }
$lock = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'analysis-tools.lock.json') -Raw | ConvertFrom-Json
New-Item -ItemType Directory -Path (Join-Path $toolkitPath 'downloads'),(Join-Path $toolkitPath 'tools'),(Join-Path $toolkitPath 'manifests') -Force | Out-Null
$records = @()
foreach ($package in $lock.packages) {
    $archivePath = Join-Path (Join-Path $toolkitPath 'downloads') $package.archive
    if (-not (Test-Path -LiteralPath $archivePath)) {
        Write-Output "Downloading $($package.name) $($package.version)"
        $partialPath = $archivePath + '.partial'
        & curl.exe --fail --location --retry 3 --silent --show-error --output $partialPath $package.url
        if ($LASTEXITCODE -ne 0) { throw "Download failed: $($package.name). Partial download retained at $partialPath" }
        if ((Get-FileHash -LiteralPath $partialPath -Algorithm $package.algorithm).Hash -ne $package.hash) { throw "Checksum mismatch: $partialPath. Refusing to extract or run." }
        Move-Item -LiteralPath $partialPath -Destination $archivePath
    }
    $actualHash = (Get-FileHash -LiteralPath $archivePath -Algorithm $package.algorithm).Hash
    if ($actualHash -ne $package.hash) { throw "Checksum mismatch: $archivePath. Refusing to extract or run." }
    $destination = Join-Path (Join-Path $toolkitPath 'tools') $package.directory
    $completionMarker = Join-Path $destination '.toolkit-package.json'
    if (Test-Path -LiteralPath $completionMarker) {
        $prior = Get-Content -LiteralPath $completionMarker -Raw | ConvertFrom-Json
        if ($prior.hash -ne $actualHash) { throw "Existing tool does not match pinned package: $destination" }
    } else {
        if (Test-Path -LiteralPath $destination) { throw "Incomplete/existing tool directory requires inspection: $destination" }
        Write-Output "Extracting verified package: $($package.name)"
        Expand-Archive -LiteralPath $archivePath -DestinationPath $destination
        [pscustomobject]@{name=$package.name;version=$package.version;hash=$actualHash;source=$package.url} | ConvertTo-Json | Set-Content -LiteralPath $completionMarker -Encoding utf8
    }
    $records += [pscustomobject]@{name=$package.name;version=$package.version;path=$destination;source=$package.url;algorithm=$package.algorithm;hash=$actualHash}
}
$sdkPath = Join-Path $toolkitPath 'tools\dotnet-10.0.402'
$dotnetExecutable = Join-Path $sdkPath 'dotnet.exe'
$env:DOTNET_ROOT = $sdkPath
$env:DOTNET_CLI_HOME = Join-Path $toolkitPath '.dotnet-home'
$env:DOTNET_SKIP_FIRST_TIME_EXPERIENCE = '1'
$env:DOTNET_CLI_TELEMETRY_OPTOUT = '1'
$env:DOTNET_NOLOGO = '1'
$nugetConfig = Join-Path $toolkitPath 'NuGet.Config'
if (-not (Test-Path -LiteralPath $nugetConfig)) {
    '<configuration><packageSources><clear /><add key="nuget.org" value="https://api.nuget.org/v3/index.json" /></packageSources></configuration>' | Set-Content -LiteralPath $nugetConfig -Encoding utf8
}
$binPath = Join-Path $toolkitPath 'tools\bin'
if (-not (Test-Path -LiteralPath (Join-Path $binPath 'ilspycmd.exe'))) {
    & $dotnetExecutable tool install ilspycmd --version $lock.ilspycmdVersion --tool-path $binPath --configfile $nugetConfig
    if ($LASTEXITCODE -ne 0) { throw 'ILSpyCmd installation failed.' }
}
& $dotnetExecutable --version
if ($LASTEXITCODE -ne 0) { throw 'Local SDK verification failed.' }
& (Join-Path $binPath 'ilspycmd.exe') --version
if ($LASTEXITCODE -ne 0) { throw 'ILSpyCmd verification failed.' }
[pscustomobject]@{createdUtc=[DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ');packages=$records;ilspycmdVersion=$lock.ilspycmdVersion;globalPathChanged=$false;gameModified=$false} | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath (Join-Path $toolkitPath 'manifests\tools.json') -Encoding utf8
Write-Output 'Portable analysis tools verified. BepInEx is staged only; no game install was touched.'
