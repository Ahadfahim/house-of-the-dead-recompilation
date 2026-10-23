# Initial Unity project recovery

Recovery began on 2026-10-23 from the statically inspected Unity 2020.3.6f1 Windows Mono player. All raw exports, patched working copies, compiler outputs and logs are outside this repository under the toolkit's recovered/ directory. The original input tree is preserved.

## Established checkpoints

1. AssetRipper 2.0.0 exported the player core with StreamingAssets skipped: project settings, a startup scene, prefabs, textures, assembly dependencies and recovered scripts. The exported ProjectVersion.txt identifies 2020.3.6f1.
2. A selected Addressables menu bundle exported four scenes: startup, loading, main menu and selection. The first selected export had missing bundle dependencies, so it is an intermediate recovery artifact.
3. A UnityFS directory index resolved missing CAB identifiers to local bundles without decompressing the whole game's asset payload. Recovery can load the selected menu bundle and identified dependencies in fresh runs, with a 4 GiB managed GC heap cap by default. Native memory is outside this cap.
4. In a separate working copy, all 2,077 recovered C# files compile with the portable SDK's Roslyn compiler: 660 firstpass files, followed by 1,417 gameplay files using the newly compiled firstpass DLL. Both original Assembly-CSharp DLLs are excluded from this final two-stage probe.

The dependency-resolved menu export includes 53 bundles and reports zero missing-bundle warning lines. Its project contains four scenes, 143 prefabs, 176 materials, 494 PNG textures, 1,550 .asset files and 203 placeholder shaders. A static YAML/meta audit resolved all 8,175 script GUID references and all non-builtin GUID references within the local Assets tree (4,285 known GUIDs). These are export/reference checks; editor import and rendering remain untested. Local manifests/recovery-checkpoint.json identifies the current recovered working copy and counts, and manifests/recovered-guid-audit.json contains the reference audit.

The sole source correction so far changes two named arguments from `_active` to `flag` to match a recovered local function signature. This fixes compiler error CS1739 without changing the passed boolean values or function body. Raw AssetRipper exports remain intact; a source-controlled helper reproduces the correction locally.

## What these checks establish

The code exports are syntactically/type compatible with the supplied player's managed references after the small named-argument correction. Compiler warnings were suppressed for this initial probe. No recovered/generated game code was executed.

This does not establish Unity Editor import, scene execution, complete material/shader reconstruction, browser compatibility or multiplayer. AssetRipper's shader export mode is Dummy: shader files are placeholders. Runtime packages are preserved as DLLs by Hybrid script export, so editor/package compatibility still needs testing. StandaloneWindows64 bundles have not become WebGL bundles.

Validated recovery currently covers the core and selected menu content. Missing-reference warnings and each run's actual included files must be checked before using an export. Complete levels/audio/animations and runtime behavior remain later recovery milestones.

An additional exploratory first-level bundle export produced 13 startup/audio/gameplay/graphics scenes, including Level_1_Gameplay. Its 224 unique missing CAB dependencies map to about 3.50 GB of additional bundles, so this is a partial research export, not a complete playable level. The validated menu working copy remains the editor-import target.

## Reproduce a core export

```powershell
./scripts/Invoke-AssetRipperRecovery.ps1 -SkipStreamingAssets

# Use the new run directory printed by the exporter:
./scripts/Prepare-RecoveredProject.ps1 -RecoveryRun '<external-toolkit>/recovered/player-core-<timestamp>'
```

Each run creates a fresh directory, stores run.json and stdout/stderr/AssetRipper logs, starts a hidden loopback-only helper and stops its own helper when done. Upstream headless export can delete an existing nonempty output path; the wrapper refuses existing export destinations. Preparation creates a separate working-project copy and refuses to overwrite it. Set a fresh WorkName for another preparation attempt.

The preparation helper compiles both recovered source assemblies and writes evidence under working-project-compile/. It uses player reference assemblies deliberately; the result is a standalone compile probe, not an editor or WebGL build.

## Recover selected bundle dependencies

Requires Python 3.9+ and lz4 (tested with existing local lz4 4.4.5). Use an isolated Python environment when installing this dependency on another workstation.

```powershell
python ./scripts/Index-UnityBundles.py '<input-data>/StreamingAssets/aa/StandaloneWindows64' --missing-log '<recovery-run>/assetripper.log' --output '<external-toolkit>/manifests/bundle-dependencies.json'

$dependencies = Get-Content '<external-toolkit>/manifests/bundle-dependencies.json' -Raw | ConvertFrom-Json
$selected = @('<input-data>/StreamingAssets/aa/StandaloneWindows64/menus_scenes_all.bundle') + @($dependencies.resolvedBundlePaths)
./scripts/Invoke-AssetRipperRecovery.ps1 -SkipStreamingAssets -AdditionalFilePaths $selected
```

The index reads recursive UnityFS bundle directory metadata only, validates sizes and supports uncompressed/LZ4 metadata. It reports unknown compression, malformed directories and ambiguous IDs rather than inventing mappings. Re-index later missing-reference logs and carry forward the already selected bundles to resolve transitive dependencies. Duplicate warning lines are not unique missing assets. An export completing is not proof that its dependencies resolved.

## Editor preparation

The user selected a new Unity installation and will handle account sign-in/activation. [Install-UnityEditor.ps1](../scripts/Install-UnityEditor.ps1) retrieves the exact 2020.3.6f1 Windows editor and WebGL module from Unity's release API (revision 338bb68529b2). It checks publisher MD5 metadata and valid Unity Authenticode signatures, records additional local SHA-256 hashes, and installs into the external toolkit. [Install-UnityHub.ps1](../scripts/Install-UnityHub.ps1) provides Hub 3.22.4 from its official versioned download, checked against the published SHA-512 and Unity signature. Activation is separate; no subscription is bought by either script. DownloadOnly stages verified installers without running them.

Use the matching editor first to assess recovery before choosing a version upgrade or rendering migration. Next inspect editor import/compiler diagnostics, script GUID references, dependency resolution, shader placeholders, missing editor support for runtime packages, and a minimal scene. See [input inspection](INPUT_INSPECTION.md) for browser constraints.

Once installation and account activation are ready, run the editor check against the prepared working copy:

```powershell
./scripts/Test-UnityEditorImport.ps1 -RecoveryRun '<external-toolkit>/recovered/<validated-run>'
```

It records a timestamped editor-import directory with Unity logs and a result record, checks compiler exit/error lines, and identifies common activation failures. Batch import compiles/imports the project without entering scene Play or building for the browser. It modifies only the prepared working copy and its generated Library/cache data, preserving raw exports. The Unity installer may enable the Windows NetFx3 prerequisite before the separate WebGL installer runs; do not start a second installer over an active setup process.

The current workstation has completed installation of Unity Editor 2020.3.6f1, WebGL support and Hub 3.22.4. `Unity.exe -version` returned 2020.3.6f1 with exit 0. The first batch project import exited 1 at the license gate. After the user's sign-in, Unity CLI confirmed an active Assigned Unity Personal license, but direct and CLI-launched imports with 2020.3.6f1 still exited 1 before compilation. The old editor rejects the Hub licensing client's signature, successfully connects to its own bundled client, then rejects activation. This evidence does not establish the underlying cause. No editor compilation or scene rendering was verified.

The import record's historical `needsUserActivation` field means the editor log rejected licensing; it does not prove that the machine lacks an active license. `licenseClientValidationFailed` records the separate signature/validation diagnostic. Check both licensing state and editor/client compatibility before asking for repeated activation. The success gate requires editor-generated firstpass/gameplay DLLs, a successful exit and no compiler-error lines. Activation is managed in [Hub Settings > Licenses](https://docs.unity.com/en-us/hub/manage-license).

### Isolated CLI diagnostics

[Install-UnityCLI.ps1](../scripts/Install-UnityCLI.ps1) installs pinned Unity CLI 1.0.0-beta.14 outside the repository, validates its publisher SHA-256 and Unity Authenticode signature, and records provenance. It leaves Hub binaries and PATH unchanged. The bundled Hub CLI is a separate version; this installation does not replace it.

```powershell
./scripts/Install-UnityCLI.ps1
$cli = '<external-toolkit>/tools/UnityCLI-1.0.0-beta.14/unity.exe'
& $cli license status --format json --non-interactive
# Windows registration takes the actual executable:
& $cli editors add '<external-toolkit>/tools/Unity-2020.3.6f1/Editor/Unity.exe' --format json
& $cli run '<external-toolkit>/recovered/<validated-run>/working-project' --editor-version 2020.3.6f1 --timeout 180 --log-file '<external-log-path>' --no-tail --format json -- -nographics
```

Keep license output local because it can contain organization and machine identifiers. Do not change signature-verification settings, edit license files, or upgrade the canonical recovered project merely to test activation. An isolated empty project and a separate 2020.3 patch installation can distinguish editor compatibility from recovered-game failures. Preserve any unrelated open Unity projects.

## Provenance

- [AssetRipper 2.0.0 command handlers](https://github.com/AssetRipper/AssetRipper/blob/2.0.0/Source/AssetRipper.GUI.Web/Pages/Commands.cs) and [export-directory behavior](https://github.com/AssetRipper/AssetRipper/blob/2.0.0/Source/AssetRipper.GUI.Web/GameFileLoader.cs).
- [AssetRipper Hybrid script mode](https://github.com/AssetRipper/AssetRipper/blob/2.0.0/Source/AssetRipper.Export/Configuration/ScriptExportMode.cs) and [UnityFS reader](https://github.com/AssetRipper/AssetRipper/blob/2.0.0/Source/AssetRipper.IO.Files/BundleFiles/FileStream/FileStreamBundleFile.cs).
- [Unity 2020.3.6f1 release and installers](https://unity.com/releases/editor/whats-new/2020.3.6f1) and [command-line installation](https://docs.unity3d.com/2020.3/Documentation/Manual/InstallingUnity.html).
- [Microsoft GC heap-limit settings](https://learn.microsoft.com/en-us/dotnet/core/runtime-config/garbage-collector#heap-hard-limit): the limit applies to the managed heap, not the entire process.
