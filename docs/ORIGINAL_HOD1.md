# Original HOD1: active scope and proof gates

The active request is to run the **original The House of the Dead 1** in a browser as a Discord Activity, with native Discord user identity and cooperative multiplayer. The supplied collection is under `C:/#Generals/game-porting-toolkit/game-input/The.House.of.The.Dead.Collection`. Static audit safely extracted a 1998 PC `THOTD.EXE` (native Windows PE32 x86) and game data from its installer. The repack's exact retail edition/provenance and browser feasibility remain unverified. The original-game audit owns the detailed evidence.

The first official Boxedwine 26R1.0 web run used its DirectDraw-capable build and launched `THOTD.EXE -ddraw`. It reached a DirectDraw flip, then failed with a WebAssembly null-function error. No recognizable original-game frame or gameplay was observed. Boxedwine remains an experiment, not a validated port. An experimental Activity media transport in another branch likewise does not establish a working original runtime or final multiplayer synchronization design.

This project previously investigated **The House of the Dead: Remake**. [Input inspection](INPUT_INSPECTION.md) and [recovery](RECOVERY.md) remain valid records for that different game and must not be read as proof about original HOD1. The toolkit and game input stay outside this repository. Do not commit or upload game binaries, extracted assets, recovered proprietary code, credentials, or generated build artifacts.

## Decisions still open

- **Runtime route:** Continue debugging the verified Windows x86/DirectDraw executable in Boxedwine or compare another faithful route. Record a reproducible original-game frame, audio, input, and performance evidence before selecting a route. Reaching a DirectDraw call without a game frame is insufficient.
- **Player scope:** Two desktop Discord users are the coordinator's provisional first proof target. User approval of the final player count, control devices, and mobile support is still outstanding.
- **Co-op behavior:** Verify whether the supplied original game exposes two independent light-gun/player inputs and what start/coin/reload actions are required. If it does not, document the exact constraint before promising two-player gameplay.
- **Network algorithm:** Use frame-numbered input relay only if deterministic replay is demonstrated across two browser runtimes with matching game/build hashes and state checks. Otherwise assess an authoritative simulation with a real state API; a framebuffer-only runtime would require a separately scoped media-streaming design.
- **Discord testing:** A configured developer app, credentials, URL mapping, reachable HTTPS/WSS origin, and two users with development access are required for live Activity acceptance. Their existence has not been established by this repository.

## Proof sequence

1. **Input audit:** Inventory the original collection without modifying supplied files. Establish provenance, exact version and hashes, executable and assets, player controls, rendering/audio path, and a reproducible local launch. State negative findings explicitly.
2. **Browser runtime:** Produce original game frames and sound from authorized local files inside a normal desktop browser. Show original title/gameplay, pointer-to-game aim, trigger/reload, start/stop, and measured frame cadence. A menu shell, fixture, or unrelated remake build fails this gate.
3. **Activity integration:** Put that runtime behind the engine-independent host in [the Discord contract](DISCORD_CONTRACT.md). Authenticate through the Embedded App SDK and backend, validate Activity instance membership, and load the same original build/data on two clients without server-uploading game files.
4. **Shared play:** Both users join one Activity instance, receive distinct game slots, see each other's real actions affect the same original run, and satisfy deterministic state-hash checks or an explicitly demonstrated authoritative synchronization path. Different instances stay isolated. Record disconnect/rejoin, oversized-room behavior, and synchronized input ordering.

Before describing a full port as feasible, capture actual startup, frame, audio, input, performance, and multiplayer evidence. A static Activity page or successful OAuth handshake alone does not meet the browser-game proof.
