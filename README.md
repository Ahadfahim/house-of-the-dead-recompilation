# House of the Dead Recompilation

Workspace for the House of the Dead recompilation project.

## Project status

Initial repository setup. Source code, build instructions, and project documentation will be added as development progresses.

Public reference sources and portable analysis tools have been prepared outside this repository. See [toolkit setup and verification](docs/TOOLKIT.md). No game/browser port has been built yet; the user is handling the game inputs.

The toolkit includes ILSpy, AssetRipper, Ghidra with Java 25, x64dbg and dnSpyEx, plus a staged BepInEx package. Pinned setup scripts keep third-party binaries outside this repository.

## Development

Follow [AGENTS.md](AGENTS.md) for source checks and GitHub synchronization. The user's personal orchestration system and task history are maintained outside this source repository; the model entry files identify the external location.
