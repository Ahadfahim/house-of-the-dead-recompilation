# Local reference and analysis toolkit

The local toolkit is at `C:/#Generals/game-porting-toolkit`, outside this source repository. Set another location with each script's ToolkitRoot parameter. Public source references, downloaded executables, private game inputs, and recovered content are not uploaded to the game GitHub repository.

## Prepared tools

| Component | Pinned version | Purpose / state |
| --- | --- | --- |
| .NET SDK | 10.0.402, Windows x64 | Portable SDK under tools/dotnet-10.0.402; the system's existing .NET installation is unchanged |
| ILSpyCmd | 11.1.0.9782 | Managed assembly inspection/decompilation; installed and version checked |
| ILSpy GUI | 11.1.0.9782, self-contained | Extracted portable desktop viewer; no GUI session has been opened |
| AssetRipper | 2.0.0, Windows x64 | Unity content inspection/recovery; headless help/version checked |
| BepInEx | 5.4.23.5, Mono x64 | Plugin loader and included Harmony components staged separately; not installed into a game |
| Ghidra | 12.2 | Native disassembly/decompilation, scripting and headless analysis; direct Java launcher provided |
| Eclipse Temurin JDK | 25.0.4.1+1, Windows x64 | Portable Java 25 required by this Ghidra release |
| x64dbg / x32dbg | 2026.05.27 snapshot | Native Windows debuggers extracted; executable headers checked; no debugging session started |
| dnSpyEx | 6.6.0, self-contained Windows x64 | .NET debugger/assembly editor extracted; executable header checked; no debugging session started |
| Unity Editor + WebGL support | 2020.3.6f1 / 338bb68529b2 | Installed in the external toolkit; editor version command passed; project import awaits user license activation |
| Unity Hub | 3.22.4 | Installed and opened for user sign-in; verified publisher SHA-512 and signature |

The eight ZIPs are pinned in [analysis-tools.lock.json](../scripts/analysis-tools.lock.json). SHA-256 release-asset digests come from publisher GitHub release metadata; Temurin's digest comes from the Adoptium API, and the .NET SDK uses Microsoft's release-metadata SHA-512. Installation refuses checksum mismatches. Downloads use a partial filename until verification succeeds. No global PATH changes are made. This is an analysis/recovery setup, not a universal executable-to-browser converter.

## Use

From this repository in PowerShell:

```powershell
# Download the source/documentation reference snapshots.
./scripts/Get-ReferenceSources.ps1

# Install the pinned tools outside the repository.
./scripts/Install-AnalysisTools.ps1

# Activate commands for this PowerShell session only.
./scripts/Enter-Toolkit.ps1
ilspycmd --version
dotnet --version
java --version

# Recheck installed packages, tool versions, and reference commits.
./scripts/Verify-Toolkit.ps1

# Verify Ghidra native import, analysis and decompilation using the JDK launcher.
./scripts/Verify-Toolkit.ps1 -RunGhidraSmoke

# Open the Ghidra desktop when needed (keeps this terminal occupied).
./scripts/Invoke-Ghidra.ps1
```

For the GUI, open `tools/ILSpy-11.1/ILSpy.exe` in the external toolkit. AssetRipper's entry is `tools/AssetRipper-2.0.0/AssetRipper.GUI.Free.exe`; `--headless --help` prints available flags without opening a browser. Do not launch installers/scripts from reference repositories merely to read their source.

Ghidra's upstream batch launcher encountered a local cmd.exe AutoRun startup hook. [Invoke-Ghidra.ps1](../scripts/Invoke-Ghidra.ps1) calls the portable Java executable directly and reads the official LaunchSupport VM settings, avoiding the batch launcher. It supports `-Headless -GhidraArguments @('project-directory', 'project-name', ...)` and caps the Java heap at 2 GB. Settings/cache/temp live under the toolkit's ghidra-user/ directory.

**Ghidra project directories must avoid `#`.** The toolkit's default path contains that character, so the native smoke project and logs go under `%LOCALAPPDATA%/GamePortingToolkit/ghidra-projects/`. Use that location for future Ghidra projects, or provide another compatible `-GhidraProjectRoot` to the verifier. The most recent smoke directory is recorded in manifests/verification.json. The JDK executable is imported statically for this check; it is not a game input.

After activation, `x64dbg` opens the x64 debugger and `dnSpy` opens dnSpyEx. Their actual paths under tools/ are `x64dbg-2026.05.27/release/x64/x64dbg.exe` and `dnSpyEx-6.6.0/dnSpy.exe`; x32dbg is under the snapshot's release/x32/ folder. GUI launch/attachment and Unity-specific debugging have not been exercised. No shell integration or debugger registration is installed.

## Choose a tool for the input

Start with ILSpy for managed Mono assemblies and AssetRipper for Unity assets. dnSpyEx adds managed debugging/editing when needed; compatibility with the game's Mono runtime must be checked first. Use Ghidra for native libraries/plugins and x64dbg for live native debugging. If the user's build is IL2CPP, inspect its exact version before selecting metadata-recovery tools. None of these tools recreate an original Unity project or produce a browser build automatically.

## Downloaded reference sources

| Repository | Local folder under references/ | Role |
| --- | --- | --- |
| [ArcadePlugin](https://github.com/argonlefou/HotdRemake_ArcadePlugin) | argonlefou--HotdRemake_ArcadePlugin | Remake input/player/gameplay hooks |
| [Remake VR](https://github.com/VR-Stereo-Hub/hotd-remake-vr) | VR-Stereo-Hub--hotd-remake-vr | Mono/HDRP architecture notes, camera/input patches |
| [HOTD2 decomp/browser](https://github.com/saul/hotd2-decomp) | saul--hotd2-decomp | Original HOTD2 browser/game-format research |
| [HOTD2 native rebuild](https://github.com/GitFist/hotd2-re) | GitFist--hotd2-re | Original HOTD2 networking/reconnection reference |
| [Dissonity](https://github.com/Furnyr/Dissonity) | Furnyr--Dissonity | Unity-to-Discord bridge source |
| [Discord examples](https://github.com/discord/embedded-app-sdk-examples) | discord--embedded-app-sdk-examples | Activity integration patterns |
| [Soundtrack mod scripts](https://github.com/tuglaw/hotdr-ost-mod) | tuglaw--hotdr-ost-mod | Audio replacement workflow reference |

These are sparse code/documentation checkouts pinned in [reference-sources.lock.json](../scripts/reference-sources.lock.json), not complete buildable projects. Binary dependencies and game-data directories are deliberately excluded; no bundled game releases are downloaded. `manifests/references.json` records source URLs, commits, local paths, and file counts. Existing references are preserved on rerun; a different commit is reported instead of silently resetting or updating it. Licenses/third-party notices must be reviewed before copying code into this project.

## Verification performed

- Source snapshots checked for excluded binary/asset file extensions and pinned commits recorded.
- All eight release archives verified against publisher digests before extraction.
- SDK and ILSpyCmd version commands passed; AssetRipper headless help/version commands passed.
- Compiled an independently created tiny test assembly with the local SDK and recovered its AddOne method using ILSpyCmd. Output is under the toolkit's smoke/ folder. This verifies the tool path, not compatibility with the user's game.
- Verified Java 25, Ghidra application version and x64dbg/x32dbg/dnSpyEx executable headers. The optional Ghidra smoke imports the portable JDK's native java.exe, analyzes it, and requires successful function decompilation through [ToolkitSmoke.java](../scripts/ghidra/ToolkitSmoke.java). This checks Ghidra's actual native decompiler path without processing a game.
- Initial tool installation did not process a game. Subsequent static input inspection listed gameplay types and decompiled one small class locally; see INPUT_INSPECTION.md. No game process has been started or patched; BepInEx remains staged.

## Next steps and deferred components

The user's supplied build has now been inspected statically: Unity 2020.3.6f1, Mono, Windows x64, HDRP assemblies and Addressables 1.17.17. See [input inspection](INPUT_INSPECTION.md) for evidence, limits and a repeatable read-only inventory command. This agrees with the earlier mod notes on engine/runtime; exact rendering package revision and game patch number remain unverified.

No exact generic recompilation plugin was found in the searched catalog. [N64Recomp](https://github.com/N64Recomp/N64Recomp) targets N64 binaries; it is not a recompiler for this Unity remake. The matching Unity Editor, WebGL module (including Unity's bundled build tools) and Hub have now been installed during [initial recovery](RECOVERY.md). IL2CPP metadata recovery and a separate standalone Emscripten installation remain deferred. Dissonity is downloaded as reference source and has not been integrated into the recovered project. No account integrations or paid services were provisioned.

Official tool sources: [ILSpy](https://github.com/icsharpcode/ILSpy), [AssetRipper](https://github.com/AssetRipper/AssetRipper), [BepInEx](https://github.com/BepInEx/BepInEx), [Microsoft SDK installation documentation](https://learn.microsoft.com/en-us/dotnet/core/tools/dotnet-install-script).

Additional official sources: [Ghidra 12.2 and its Java 25 requirement](https://github.com/NationalSecurityAgency/ghidra/tree/Ghidra_12.2_build), [Temurin archive verification](https://adoptium.net/installation/archives/), [x64dbg](https://github.com/x64dbg/x64dbg), [dnSpyEx](https://github.com/dnSpyEx/dnSpy).
