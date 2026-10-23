# House of the Dead Recompilation

Workspace for the House of the Dead recompilation project.

## Project status

Initial tooling and input inspection are complete. The supplied game is a Unity 2020.3.6f1 Windows x64 Mono build with managed assemblies and Addressables content. See [verified input findings and porting constraints](docs/INPUT_INSPECTION.md). The original source project is unavailable; no browser build has been demonstrated.

Initial recovery has now produced a Unity project export and four startup/menu scenes. All 2,077 recovered C# files compile in a standalone two-stage probe after two named-argument corrections. Unity Editor import, rendering and browser execution remain unverified. See [recovery checkpoints and commands](docs/RECOVERY.md).

Public reference sources, game inputs and portable analysis tools are stored outside this repository. See [toolkit setup and verification](docs/TOOLKIT.md). Game binaries/assets, raw inventories and recovered code are not uploaded to this repository.

The toolkit includes ILSpy, AssetRipper, Ghidra with Java 25, x64dbg and dnSpyEx, plus a staged BepInEx package. Pinned setup scripts keep third-party binaries outside this repository.

## Development

Follow [AGENTS.md](AGENTS.md) for source checks and GitHub synchronization. The user's personal orchestration system and task history are maintained outside this source repository; the model entry files identify the external location.
