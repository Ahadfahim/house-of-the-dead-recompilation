param(
    [Parameter(Mandatory)][string]$RecoveryRun,
    [string]$ToolkitRoot = 'C:\#Generals\game-porting-toolkit',
    [ValidatePattern('^[a-zA-Z0-9_-]+$')][string]$WorkName = 'working-project'
)
$ErrorActionPreference = 'Stop'
$runRoot = (Resolve-Path -LiteralPath $RecoveryRun).Path.TrimEnd('\')
$compileRecord = Get-Content -LiteralPath (Join-Path $runRoot ($WorkName+'-compile\result.json')) -Raw | ConvertFrom-Json
$project = (Resolve-Path -LiteralPath $compileRecord.workingProject).Path.TrimEnd('\')
if ($project -ne (Join-Path $runRoot $WorkName)) { throw 'Import only the prepared working copy, never raw exports or input.' }
if ($compileRecord.firstpassCompilerExit -ne 0 -or $compileRecord.compilerExit -ne 0) { throw 'Prepare and compile the recovered source first.' }
$version = Get-Content -LiteralPath (Join-Path $project 'ProjectSettings\ProjectVersion.txt') -Raw
if ($version -notmatch 'm_EditorVersion: 2020\.3\.6f1\s') { throw 'Project version differs from the pinned editor.' }
$installation = Get-Content -LiteralPath (Join-Path $ToolkitRoot 'manifests\unity-editor-installation.json') -Raw | ConvertFrom-Json
if (-not $installation.installed) { throw 'Finish the editor/WebGL installation before importing.' }
$editor = Join-Path $installation.editorDirectory 'Editor\Unity.exe'
$checkRoot = Join-Path $runRoot ('editor-import-'+[DateTime]::UtcNow.ToString('yyyyMMddTHHmmssfffZ'))
New-Item -ItemType Directory -Path $checkRoot | Out-Null
$editorLog = Join-Path $checkRoot 'editor.log'
$recordPath = Join-Path $checkRoot 'result.json'
$record = [ordered]@{startedUtc=[DateTime]::UtcNow.ToString('o');workingProject=$project;method='Unity batch import/compilation; no scene Play or browser build';status='starting';editorLog=$editorLog;processId=$null;exitCode=$null;needsUserActivation=$false}
$record | ConvertTo-Json | Set-Content -LiteralPath $recordPath -Encoding utf8
$arguments = @('-batchmode','-nographics','-quit','-projectPath',('"'+$project+'"'),'-logFile',('"'+$editorLog+'"'))
$process = Start-Process -FilePath $editor -ArgumentList $arguments -WindowStyle Hidden -RedirectStandardOutput (Join-Path $checkRoot 'stdout.log') -RedirectStandardError (Join-Path $checkRoot 'stderr.log') -PassThru
$record.processId = $process.Id
$record.status = 'importing'
$record | ConvertTo-Json | Set-Content -LiteralPath $recordPath -Encoding utf8
Write-Output "Unity import check running as PID $($process.Id); log: $editorLog"
$deadline = [DateTime]::UtcNow.AddMinutes(15)
while (-not $process.WaitForExit(1000)) {
    if ([DateTime]::UtcNow -gt $deadline) { Stop-Process -Id $process.Id; $process.WaitForExit(); break }
}
$record.exitCode = $process.ExitCode
$log = if (Test-Path -LiteralPath $editorLog) { Get-Content -LiteralPath $editorLog -Raw } else { '' }
$record.needsUserActivation = $log -match '(?i)No valid Unity.*licen[cs]e|Failed to activate|license.*not.*active|Entitlement.*not.*active|has not been activated with a valid [Ll]icense'
$record['licenseClientValidationFailed'] = $log -match '(?i)LicensingClient has failed validation|Error: Code \d+ while verifying Licensing Client signature'
$compilerErrors = [regex]::Matches($log, 'error CS\d+:').Count
$record['compilerErrorLines'] = $compilerErrors
$record['finishedUtc'] = [DateTime]::UtcNow.ToString('o')
$scriptAssemblies = Join-Path $project 'Library\ScriptAssemblies'
$record['editorCompiledAssembliesPresent'] = (Test-Path -LiteralPath (Join-Path $scriptAssemblies 'Assembly-CSharp.dll')) -and (Test-Path -LiteralPath (Join-Path $scriptAssemblies 'Assembly-CSharp-firstpass.dll'))
$record.status = if ($record.needsUserActivation) { 'editor rejected licensing; check activation and licensing-client compatibility' } elseif ($process.ExitCode -eq 0 -and $compilerErrors -eq 0 -and $record.editorCompiledAssembliesPresent) { 'batch import exited successfully; inspect log warnings; Play/render/browser not tested' } else { 'failed; inspect editor log' }
$record | ConvertTo-Json | Set-Content -LiteralPath $recordPath -Encoding utf8
Write-Output $record.status
if ($process.ExitCode -ne 0 -or $compilerErrors -ne 0 -or $record.needsUserActivation -or -not $record.editorCompiledAssembliesPresent) { throw "Unity import not verified. Result: $recordPath" }
