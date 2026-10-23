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

The four ZIPs are pinned in [analysis-tools.lock.json](../scripts/analysis-tools.lock.json). SHA-256 release-asset digests come from the publisher's GitHub release metadata; the SDK uses Microsoft's release-metadata SHA-512. Installation refuses checksum mismatches. No global PATH changes are made. This is an analysis/recovery setup, not a universal executable-to-browser converter.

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

# Recheck installed packages, tool versions, and reference commits.
./scripts/Verify-Toolkit.ps1
```

For the GUI, open `tools/ILSpy-11.1/ILSpy.exe` in the external toolkit. AssetRipper's entry is `tools/AssetRipper-2.0.0/AssetRipper.GUI.Free.exe`; `--headless --help` prints available flags without opening a browser. Do not launch installers/scripts from reference repositories merely to read their source.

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
- All four release archives verified against publisher digests before extraction.
- SDK and ILSpyCmd version commands passed; AssetRipper headless help/version commands passed.
- Compiled an independently created tiny test assembly with the local SDK and recovered its AddOne method using ILSpyCmd. Output is under the toolkit's smoke/ folder. This verifies the tool path, not compatibility with the user's game.
- No game process was started, patched, or decompiled; BepInEx remains staged until the actual runtime, architecture, and game path are verified.

## Next steps and deferred components

The user is providing game files. Inspect that local build first to verify the engine version, Mono versus IL2CPP, architecture, and dependency inventory. Public mod notes describe one Unity 2020.3.6f1 Mono/HDRP build; that is a lead rather than verification of the user's files.

No exact generic recompilation plugin was found in the searched catalog. [N64Recomp](https://github.com/N64Recomp/N64Recomp) targets N64 binaries; it is not a recompiler for this Unity remake. IL2CPP recovery tools, Ghidra/JDK, Unity Editor/Web build support, and Emscripten are deferred until the actual input and port route require them. Dissonity is downloaded as reference source, not installed in a nonexistent Unity project. No account integrations or paid services were provisioned.

Official tool sources: [ILSpy](https://github.com/icsharpcode/ILSpy), [AssetRipper](https://github.com/AssetRipper/AssetRipper), [BepInEx](https://github.com/BepInEx/BepInEx), [Microsoft SDK installation documentation](https://learn.microsoft.com/en-us/dotnet/core/tools/dotnet-install-script).
