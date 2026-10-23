# Initial game input inspection

Static inspection performed on 2026-10-23. The supplied Windows player build remains outside this repository. No game executable, bundled installer or plugin was run; no game input was modified. Raw inventories, filenames, hashes, class indexes and the focused decompilation output remain local.

## Verified findings

| Item | Evidence / result |
| --- | --- |
| Engine | Unity 2020.3.6f1 string in globalgamemanagers; launcher/UnityPlayer file versions also identify 2020.3.6 |
| Platform | Launcher PE header is x64; Addressables settings identify StandaloneWindows64 |
| Scripting runtime | MonoBleedingEdge plus Managed/Assembly-CSharp.dll; no root GameAssembly.dll |
| Input size | 500 files; 7,708,378,742 bytes (about 7.18 GiB) |
| Managed assemblies | 142 DLLs; ILSpy produced 1,867 class-list entries for the gameplay assembly, including nested/compiler-generated types and a module entry |
| Focused decompilation | ILSpy recovered a 50-line input-parameter ScriptableObject class into an external inspection folder; gameplay logic and full project compilability remain untested |
| Rendering evidence | High Definition Render Pipeline assemblies present; exact package/custom-fork revision is unverified because their assembly/file versions are 0.0.0.0 |
| Content delivery | Addressables 1.17.17 in runtime settings, local catalog, 298 .bundle files |
| Audio | Seven FMOD bank files; native FMOD and Resonance Audio libraries |
| Other integrations | Rewired, Cinemachine, Steamworks managed assemblies; eight x64 native plugin DLLs, including DirectInput and a generated Burst library |
| Original project | No C# source files, Packages/manifest.json or ProjectSettings/ProjectVersion.txt found in the supplied tree |

The retail game update/build number, full asset/catalog completeness and original/unmodified provenance have not been verified. The executable's 2020.3.6 version identifies Unity, not a game patch number. Dependency names show what is supplied; they do not prove every library or multiplayer-related class is used at runtime.

## Implications for a browser port

The evidence supports starting with managed assembly recovery through ILSpy and Unity content inspection through AssetRipper. Ghidra remains available for native dependencies. An IL2CPP metadata dumper is not needed for the observed Mono player.

Rendering is a significant compatibility question: HDRP 10 documentation excludes OpenGL/OpenGL ES, while Unity 2020.3 WebGL uses graphics based on OpenGL ES. These published constraints suggest a rendering migration; the exact custom HDRP implementation still needs inspection. See [HDRP requirements](https://docs.unity3d.com/Packages/com.unity.render-pipelines.high-definition@10.5/manual/System-Requirements.html) and [Unity 2020.3 WebGL overview](https://docs.unity3d.com/2020.3/Documentation/Manual/webgl-technical-overview.html).

The supplied native Windows DLLs and StandaloneWindows64 asset bundles are inputs for assessing replacements/rebuilds, not browser-ready outputs. A recovered Unity project, working editor compilation, graphics/audio/input compatibility and a small browser build must be demonstrated before estimating a full port or adding Discord multiplayer. Class names containing multiplayer do not establish network co-op support.

## Repeat the static inventory

Requires Python 3.9+ and an extracted game folder. Pass the actual local input path; do not place the output in the input tree or source repository:

```powershell
python ./scripts/Inspect-GameInput.py '<game-folder>' --output '<external-toolkit>/manifests/game-input-inventory.json'
```

The script reads filesystem metadata, selected hashes, PE headers, the serialized Unity header and Addressables settings. It never loads or executes game code. Its file list and selected SHA-256 hashes help identify the same inputs on takeover. Full recovered source and game content must remain outside this repository.

## Next technical milestone

Assess project recovery into a separate external working directory, preserving the input tree. Measure asset/scene/material recovery, managed compilation failures and dependency gaps first. Then use one small scene to test a browser-compatible rendering/audio/input path. No project export, editor installation, game launch, browser build or Discord app was performed during this inspection.
