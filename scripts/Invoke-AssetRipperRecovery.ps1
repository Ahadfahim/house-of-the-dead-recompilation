param(
    [string]$ToolkitRoot = 'C:\#Generals\game-porting-toolkit',
    [string]$InputPath = 'C:\#Generals\game-porting-toolkit\game-input\THE HOUSE OF THE DEAD Remake',
    [switch]$SkipStreamingAssets,
    [string[]]$AdditionalFilePaths = @(),
    [ValidateRange(1,16)][int]$ManagedHeapLimitGiB = 4
)
$ErrorActionPreference = 'Stop'
$toolkit = [IO.Path]::GetFullPath($ToolkitRoot).TrimEnd('\')
$inputRoot = (Resolve-Path -LiteralPath $InputPath).Path.TrimEnd('\')
$sourceRoot = [IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot)).TrimEnd('\')
$toolDirectory = Join-Path $toolkit 'tools\AssetRipper-2.0.0'
$executable = Join-Path $toolDirectory 'AssetRipper.GUI.Free.exe'
if (-not (Test-Path -LiteralPath $executable)) { throw 'Install the pinned toolkit first.' }
if (Test-Path -LiteralPath (Join-Path $toolDirectory 'AssetRipper.Settings.json')) { throw 'Existing AssetRipper settings require inspection before this controlled recovery run.' }
$recoveryRoot = [IO.Path]::GetFullPath((Join-Path $toolkit 'recovered'))
foreach ($protected in @($inputRoot, $sourceRoot)) {
    if ($recoveryRoot -eq $protected -or $recoveryRoot.StartsWith($protected + '\', [StringComparison]::OrdinalIgnoreCase) -or $protected.StartsWith($recoveryRoot + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Recovery workspace must be separate from input and source.' }
}
$mode = if ($SkipStreamingAssets) { 'player-core' } else { 'full-input' }
if ($AdditionalFilePaths.Count) {
    if (-not $SkipStreamingAssets) { throw 'Selected bundle runs require SkipStreamingAssets to avoid loading all bundles too.' }
    $mode = 'selected-bundles'
    $AdditionalFilePaths = @($AdditionalFilePaths | ForEach-Object {
        $path = (Resolve-Path -LiteralPath $_).Path
        if (-not $path.StartsWith($inputRoot + '\', [StringComparison]::OrdinalIgnoreCase) -or [IO.Path]::GetExtension($path) -ne '.bundle') { throw 'Additional files must be .bundle files inside the canonical input tree.' }
        $path
    })
}
$runDirectory = Join-Path $recoveryRoot ($mode + '-' + [DateTime]::UtcNow.ToString('yyyyMMddTHHmmssfffZ'))
$exportDirectory = Join-Path $runDirectory 'export'
if (Test-Path -LiteralPath $runDirectory) { throw 'Refusing to overwrite an existing recovery run.' }
New-Item -ItemType Directory -Path $runDirectory -Force | Out-Null
$logPath = Join-Path $runDirectory 'assetripper.log'
$recordPath = Join-Path $runDirectory 'run.json'
$record = [ordered]@{startedUtc=[DateTime]::UtcNow.ToString('o');input=$inputRoot;additionalFiles=$AdditionalFilePaths;managedHeapLimitGiB=$ManagedHeapLimitGiB;runDirectory=$runDirectory;exportDirectory=$exportDirectory;mode=$mode;status='starting';assetRipperVersion='2.0.0';scriptMode='Hybrid';shaderMode='Dummy';processId=$null;endpoint=$null;projectDirectory=$null;failure=$null}
function Save-Run { $record | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $recordPath -Encoding utf8 }
Save-Run
$portProbe = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
$portProbe.Start()
$port = $portProbe.LocalEndpoint.Port
$portProbe.Stop()
$endpoint = "http://127.0.0.1:$port"
$process = $null
try {
    $previousHeapLimit = $env:DOTNET_GCHeapHardLimit
    try {
        $env:DOTNET_GCHeapHardLimit = ([long]$ManagedHeapLimitGiB * 1GB).ToString('X')
        $process = Start-Process -FilePath $executable -ArgumentList @('--headless','--port',"$port",'--log-path',('"'+$logPath+'"')) -WorkingDirectory $runDirectory -WindowStyle Hidden -RedirectStandardOutput (Join-Path $runDirectory 'stdout.log') -RedirectStandardError (Join-Path $runDirectory 'stderr.log') -PassThru
    } finally { $env:DOTNET_GCHeapHardLimit = $previousHeapLimit }
    $record.processId = $process.Id
    $record.endpoint = $endpoint
    Save-Run
    $ready = $false
    $deadline = [DateTime]::UtcNow.AddSeconds(45)
    while ([DateTime]::UtcNow -lt $deadline) {
        if ($process.HasExited) { throw 'AssetRipper exited during startup; inspect stdout/stderr logs.' }
        try { $response = Invoke-WebRequest -Uri $endpoint -TimeoutSec 2; $ready = $response.StatusCode -eq 200 -and $response.Content -match 'AssetRipper' } catch { $ready = $false }
        if ($ready) { break }
        Start-Sleep -Milliseconds 500
    }
    if (-not $ready) { throw 'Local AssetRipper server did not become ready.' }
    $settings = @{ScriptExportMode='Hybrid';ShaderExportMode='Dummy';PreferOriginalTextureExtension='on'}
    if ($SkipStreamingAssets) { $settings.IgnoreStreamingAssets = 'on' }
    Invoke-WebRequest -Uri ($endpoint + '/Settings/Update') -Method Post -Body $settings -TimeoutSec 30 | Out-Null
    $record.status = 'loading'
    Save-Run
    Write-Output "Loading $mode from $inputRoot; logs: $runDirectory"
    $paths = @($inputRoot) + $AdditionalFilePaths
    $formBody = ($paths | ForEach-Object { 'Path=' + [Uri]::EscapeDataString($_) }) -join '&'
    Invoke-WebRequest -Uri ($endpoint + '/LoadFile') -Method Post -Body $formBody -ContentType 'application/x-www-form-urlencoded' -TimeoutSec 3600 | Out-Null
    # Headless AssetRipper deletes nonempty export directories. Never pass an existing path.
    if (Test-Path -LiteralPath $exportDirectory) { throw 'Refusing to export over an existing directory.' }
    $record.status = 'exporting'
    Save-Run
    Write-Output "Exporting to fresh directory: $exportDirectory"
    Invoke-WebRequest -Uri ($endpoint + '/Export/UnityProject') -Method Post -Body @{Path=$exportDirectory;CreateSubfolder='false'} -TimeoutSec 3600 | Out-Null
    $versionFiles = @(Get-ChildItem -LiteralPath $exportDirectory -Filter ProjectVersion.txt -File -Recurse)
    if ($versionFiles.Count -ne 1) { throw 'Export did not yield exactly one Unity ProjectVersion.txt; inspect logs/output.' }
    $record.projectDirectory = Split-Path -Parent (Split-Path -Parent $versionFiles[0].FullName)
    if (-not (Test-Path -LiteralPath (Join-Path $record.projectDirectory 'Assets'))) { throw 'Export has no Assets directory.' }
    $record.status = 'exported; editor import and compilation not verified'
    Save-Run
    Write-Output "Recovery export finished: $($record.projectDirectory)"
} catch {
    $record.status = 'failed; partial output preserved'
    $record.failure = $_.Exception.Message
    Save-Run
    throw
} finally {
    if ($null -ne $process -and -not $process.HasExited) { Stop-Process -Id $process.Id; $process.WaitForExit() }
    $record['finishedUtc'] = [DateTime]::UtcNow.ToString('o')
    $record['serverStopped'] = $true
    Save-Run
}
