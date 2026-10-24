# House of the Dead Recompilation

Workspace for bringing the **original The House of the Dead (HOD1)** to a browser and, if the runtime route proves viable, a Discord Activity with Discord identity and cooperative play.

## Project status

The active input is the original HOD1 collection under the local toolkit's `game-input/The.House.of.The.Dead.Collection` directory. A static audit identified a 1998 Windows x86 `THOTD.EXE` and original PC game data. An initial official Boxedwine web experiment reached a DirectDraw flip, then failed with a WebAssembly runtime error before showing a recognizable game frame. The reproducible `berrry-wine` browser runtime package and `Hod1Runtime` adapter live under `runtime/`; see [browser runtime packaging and adapter guide](docs/RUNTIME.md), [original HOD1 scope and acceptance gates](docs/ORIGINAL_HOD1.md), and the [Discord Activity integration contract](docs/DISCORD_CONTRACT.md).

Two desktop players are a **provisional proof target**, not a final player-count or platform decision. The first implementation must be driven by the original game's actual binary route and input capabilities; a web shell or placeholder game does not count as a port.

The earlier **House of the Dead: Remake** track is preserved as historical work. Its supplied game is a Unity 2020.3.6f1 Windows x64 Mono build with managed assemblies and Addressables content; see [verified Remake input findings](docs/INPUT_INSPECTION.md). A menu recovery project was exported and all 2,077 recovered C# files compile in standalone probes and in a separate Unity 2020.3.49f1 working copy. Editor batch import passes after normalizing numeric defaults in five placeholder shaders. Scene Play, rendering, and browser execution remain unverified; original shaders are still missing. See [Remake recovery checkpoints](docs/RECOVERY.md). These results do not establish a route for original HOD1.

Public reference sources, game inputs and portable analysis tools are stored outside this repository. See [toolkit setup and verification](docs/TOOLKIT.md). Game binaries/assets, raw inventories and recovered code are not uploaded to this repository.

The toolkit includes ILSpy, AssetRipper, Ghidra with Java 25, x64dbg and dnSpyEx, plus a staged BepInEx package. Pinned setup scripts keep third-party binaries outside this repository.

## Discord Activity

[`activity/`](activity/README.md) is an engine-independent Discord Activity shell for two-player co-op: one elected host runs the game runtime in their own browser from administrator-hosted game data (downloaded and cached automatically, no folder picker) and streams encoded video and audio to guests, who send input back. It ships only a labeled `TEST FIXTURE - not the game` runtime, an adapter interface for the real original-HOD1 runtime, the room server, and tests. See [activity/README.md](activity/README.md) for setup, environment variables, Developer Portal URL mappings and the local two-tab dev flow.

## Development

Follow [AGENTS.md](AGENTS.md) for source checks and GitHub synchronization. The user's personal orchestration system and task history are maintained outside this source repository; the model entry files identify the external location.
