param(
    [Parameter(Mandatory)][string]$RecoveryRun,
    [string]$ToolkitRoot = 'C:\#Generals\game-porting-toolkit',
    [ValidatePattern('^[a-zA-Z0-9_-]+$')][string]$WorkName = 'working-project'
)
$ErrorActionPreference = 'Stop'
$runRoot = (Resolve-Path -LiteralPath $RecoveryRun).Path.TrimEnd('\')
$sourceRoot = [IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot)).TrimEnd('\')
if ($runRoot -eq $sourceRoot -or $runRoot.StartsWith($sourceRoot + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Recovery data must stay outside the source repository.' }
$run = Get-Content -LiteralPath (Join-Path $runRoot 'run.json') -Raw | ConvertFrom-Json
if ($run.status -notlike 'exported;*') { throw 'Only a completed recovery export can be prepared.' }
$rawProject = [IO.Path]::GetFullPath($run.projectDirectory)
if (-not $rawProject.StartsWith((Join-Path $runRoot 'export') + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Raw project is outside this recovery run.' }
$workProject = Join-Path $runRoot $WorkName
if (Test-Path -LiteralPath $workProject) { throw 'Preserving existing working copy; use a new WorkName for another attempt.' }
Copy-Item -LiteralPath $rawProject -Destination $workProject -Recurse
$scriptFile = Join-Path $workProject 'Assets\Scripts\Assembly-CSharp\HD_OverlayTextNotificationsManager.cs'
$scriptText = Get-Content -LiteralPath $scriptFile -Raw
$namedArgumentCount = [regex]::Matches($scriptText, '_setActive\(_active: (true|false)\)').Count
if ($namedArgumentCount -ne 2 -or $scriptText -notmatch 'void _setActive\(bool flag\)') { throw 'Known decompiler artifact changed; inspect instead of applying an unverified fix.' }
$scriptText = $scriptText.Replace('_setActive(_active: true)', '_setActive(flag: true)').Replace('_setActive(_active: false)', '_setActive(flag: false)')
[IO.File]::WriteAllText($scriptFile, $scriptText, [Text.UTF8Encoding]::new($false))
$managedRoot = Join-Path $run.input 'The House of the Dead Remake_Data\Managed'
$probeDirectory = Join-Path $runRoot ($WorkName + '-compile')
New-Item -ItemType Directory -Path $probeDirectory | Out-Null
$scripts = @(Get-ChildItem -LiteralPath (Join-Path $workProject 'Assets\Scripts') -File -Filter *.cs -Recurse)
$firstpassScripts = @(Get-ChildItem -LiteralPath (Join-Path $workProject 'Assets\Plugins\Assembly-CSharp-firstpass') -File -Filter *.cs -Recurse)
$references = @(Get-ChildItem -LiteralPath $managedRoot -File -Filter *.dll | Where-Object { $_.Name -notlike 'Assembly-CSharp*' } | ForEach-Object { $_.FullName })
$outputAssembly = Join-Path $probeDirectory 'Assembly-CSharp.dll'
& (Join-Path $PSScriptRoot 'Enter-Toolkit.ps1') -ToolkitRoot $ToolkitRoot
function Invoke-CompilePhase($files, $referencePaths, [string]$assemblyName) {
    $target = Join-Path $probeDirectory ($assemblyName + '.dll')
    $response = @('/nologo','/target:library','/nostdlib+','/unsafe+','/langversion:8.0','/warn:0',('/out:"'+$target+'"'))
    $response += $referencePaths | ForEach-Object { '/reference:"'+$_+'"' }
    $response += $files | ForEach-Object { '"'+$_.FullName+'"' }
    $responsePath = Join-Path $probeDirectory ($assemblyName + '.rsp')
    $response | Set-Content -LiteralPath $responsePath -Encoding utf8
    & (Join-Path $env:DOTNET_ROOT 'dotnet.exe') (Join-Path $env:DOTNET_ROOT 'sdk\10.0.402\Roslyn\bincore\csc.dll') ('@'+$responsePath) *> (Join-Path $probeDirectory ($assemblyName + '.log'))
    return $LASTEXITCODE
}
$firstpassExit = Invoke-CompilePhase $firstpassScripts $references 'Assembly-CSharp-firstpass'
$compilerExit = $null
if ($firstpassExit -eq 0) {
    $compilerExit = Invoke-CompilePhase $scripts ($references + @((Join-Path $probeDirectory 'Assembly-CSharp-firstpass.dll'))) 'Assembly-CSharp'
}
$result = [ordered]@{checkedUtc=[DateTime]::UtcNow.ToString('o');rawProject=$rawProject;workingProject=$workProject;sourceFiles=($scripts.Count+$firstpassScripts.Count);firstpassSourceFiles=$firstpassScripts.Count;mainSourceFiles=$scripts.Count;referenceAssemblies=$references.Count;fixes=@('two named arguments changed from _active to flag to match the recovered local function');firstpassCompilerExit=$firstpassExit;compilerExit=$compilerExit;warnings='suppressed for this initial probe';method='two-stage standalone Roslyn compile, firstpass from recovered source then gameplay referencing that new DLL; original Assembly-CSharp DLLs excluded; no generated/game assembly executed';unityEditorImport='not verified';runtimeBehavior='not verified';shaderRecovery='dummy shader placeholders';outputAssembly=$outputAssembly}
if ($firstpassExit -eq 0 -and $compilerExit -eq 0) { $result['outputSha256'] = (Get-FileHash -LiteralPath $outputAssembly -Algorithm SHA256).Hash }
$result | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $probeDirectory 'result.json') -Encoding utf8
if ($firstpassExit -ne 0 -or $null -eq $compilerExit -or $compilerExit -ne 0) { throw "Standalone compile probe failed. Inspect logs in $probeDirectory" }
Write-Output "PASS: $($scripts.Count+$firstpassScripts.Count) recovered C# files compile in firstpass/gameplay stages. Unity editor import and runtime behavior remain unverified."
Write-Output "Working copy: $workProject"
