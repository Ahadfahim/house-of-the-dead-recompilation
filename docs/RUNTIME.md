# Original HOD1 Browser Runtime (`runtime/`)

Reproducible `berrry-wine` packaging, combined 2-player `GAMEBIOS` + CD-DA audio patch series, and TypeScript `RuntimeAdapter` (`Hod1Runtime`) for running the user's local **The House of the Dead (1998 PC, `THOTD.EXE`)** installation in the browser — both with and without cross-origin isolation (`SharedArrayBuffer`).

No proprietary game binaries, assets, configuration files, audio tracks, or screenshots are stored in this repository. The browser reads the user's local game folder directly via `<input type="file" webkitdirectory>` or `showDirectoryPicker()`.

---

## Directory Layout

| Path | Purpose |
|---|---|
| `runtime/berrry/upstream` | Pinned submodule (`vgrichina/berrry-wine` at `7f7358c160ae7185fc38f9a15447a6d20c00f97e`). Left untouched by the build. |
| `runtime/berrry/patches/series` | Ordered patch queue applied in an owned build worktree (`runtime/berrry/.build/upstream-worktree`). |
| `runtime/berrry/build.sh` | Reproducible build script (invoked via `scripts/build-runtime.sh` or `scripts/build-runtime.ps1`). |
| `runtime/berrry/tools/reseal-census.cjs` | Re-seals `tools/callback-ownership-census.json` only for files touched by the patch series whose callback boundary shape is unchanged. |
| `runtime/berrry/tools/reset-dist.cjs` | Safely resets only the owned `runtime/dist` output directory before staging. |
| `runtime/berrry/tools/stage-bundle.cjs` | Stages `runtime/dist/berrry/`, `runtime/dist/hod1/`, and `runtime/dist/demo/` with `BUILD.json` provenance. |
| `runtime/hod1/src/index.ts` | `Hod1Runtime` and `hod1RuntimeFactory()` implementing the Activity `RuntimeAdapter` contract. |
| `runtime/hod1/src/files.ts` | Local folder indexing (`collectGameFiles`) and SHA-256 verification (`verifyRequiredFiles`). |
| `runtime/hod1/src/menu-hand.ts` | `MenuHandSync`: keeps the main-menu skeleton hand on the P1 pointer (see [Menu hand](#menu-hand-runtimehod1srcmenu-handts) below). |
| `runtime/hod1/src/types.ts` | Structural `RuntimeAdapter`, `PlayerInput`, `RuntimeSource`, and `RuntimeInfo` types. |
| `runtime/hod1/test/lifecycle.test.mjs` | Node unit tests covering `start()` cancellation on `stop()`/`dispose()`, embedded app config, and P1/P2 input + menu mouse forwarding and the letterboxed picture mapping. |
| `runtime/hod1/test/menu-hand.test.mjs` | Node unit tests for `MenuHandSync` against a simulated clamped relative-mouse counter. |
| `runtime/demo/` | Minimal static server (`serve.mjs`), demo host (`index.html`, `demo.js`), and Playwright Chrome smoke test (`smoke.mjs`). |

---

## Reproducible Non-Destructive Build

`runtime/berrry/build.sh` never modifies, resets, or cleans `runtime/berrry/upstream`:

1. Verifies the pinned commit (`7f7358c160ae7185fc38f9a15447a6d20c00f97e`) is present in `runtime/berrry/upstream`.
2. Creates or resets a single persistent owned build worktree at `runtime/berrry/.build/upstream-worktree` (gitignored) with `core.autocrlf=false` and `core.eol=lf`. Tracked files are reset to `$PIN` and untracked non-ignored files are cleaned inside `.build/upstream-worktree`, while preserving `node_modules/` and `build/.hod1-stamp` across incremental runs.
3. Applies all patches in `runtime/berrry/patches/series` inside `.build/upstream-worktree` and runs `reseal-census.cjs`.
4. Computes a SHA-256 build stamp over `$PIN`, every patch in `series`, `reseal-census.cjs`, `reset-dist.cjs`, `stage-bundle.cjs`, and `build.sh`. When the stamp mismatches (or `--force-wasm` is passed), runs upstream `tools/build.sh` inside `.build/upstream-worktree` to produce `build/wine-assembly.wasm` and `build/wine-assembly.compat.wasm`.
5. Compiles `runtime/hod1` with `tsc -p hod1/tsconfig.json` and stages the self-contained static bundle into `runtime/dist/`.

### Build Commands

From Git Bash:
```bash
bash scripts/build-runtime.sh
```

From PowerShell (automatically locates Git for Windows' `bash.exe` rather than WSL `bash`):
```powershell
pwsh -File scripts/build-runtime.ps1
```

---

## Patch Series (`runtime/berrry/patches/series`)

1. **`0001-hod1-probe-load-Sega-gamebios.dll-as-a-real-app-loca.patch`**: Initial probe registration in `lib/dll-registry.js`.
2. **`0002-hod1-probe-register-local-hod1-app-THOTD.EXE-tree-ma.patch`**: Registers the local `hod1` candidate entry in `lib/apps.js`.
3. **`0003-hod1-runtime-let-a-same-origin-embedder-register-an-.patch`**: Allows a same-origin parent window to set `iframe.wineEmbeddedApps = { [id]: entry }` before navigating the iframe so `?app=<id>` boots from in-memory `blob:` URLs (`exeUrl` + `files`) with no server upload.
4. **`0004-hod1-input-audio-combined.patch`**: Combines the two-player `GAMEBIOS` input route (Task F) and CD-DA / DirectSound / Web Audio output route (Task G):
   - **`src/09a7j-gamebios.wat` & `lib/hod1-gamebios.js`**: Replaces retail `GAMEBIOS.DLL` (which probes a physical ISA card via ring-3 `IN`/`OUT`) with built-in handlers for all 30 `__cdecl` exports forwarding to `gamebios_call(fn, a0, a1, a2)`. Exposes `window.hod1Input.set(slot, { x, y, trigger, start, offscreen })` backed by an atomic ring buffer (`SharedArrayBuffer` when cross-origin isolated, `ArrayBuffer` + `postMessage` fallback otherwise) and overlays only the guest VFS copy of `c:\thotd.cfg` with `P1 = 5` (Lightgun 1), `P2 = 6` (Lightgun 2), and `freePlay = 1`.
   - **`lib/cd-track-files.js`**: Mounts compressed per-track audio (`Music/Track02.ogg` .. `Music/Track12.ogg`) onto `D:\` as a mixed-mode CD-ROM (Track 1 data, Tracks 2–12 audio). Supports both string templates (`Music/Track%02d.ogg`) and explicit track-number-to-`blob:`-URL maps (`trackFiles: Record<number, string>`), probing Ogg Vorbis/Opus stream headers and last-page granule positions for synchronous MCI track lengths and decoding tracks on demand via `AudioContext.decodeAudioData`.
   - **`src/09a3-handlers-audio.wat`, `src/09a8-handlers-directx.wat`, & `lib/host-audio.js`**: Implements `AUXCAPS_CDAUDIO` (`auxGetNumDevs`, `auxGetDevCapsA`, `auxGetVolume`, `auxSetVolume`) so the game's BGM volume control scales the dedicated CD bus; routes DirectSound primary-buffer `SetVolume` to the Wave mixer bus; and implements DirectSound's decibel pan law.
   - **`lib/audio-output.js`**: Exposes `window.WineAudioOutput` (`getOutputNode()`, `getMediaStream()`, `onOutput()`, `setMonitor()`) carrying the mixed master output (DirectSound voices + waveOut + MIDI + MCI `cdaudio`).

---

## `Hod1Runtime` Adapter (`runtime/hod1/src/index.ts`)

`Hod1Runtime` implements `RuntimeAdapter`:

- **`load(source, context)`**:
  - Walks the user-picked folder (`FileSystemDirectoryHandle` or `FileList`), locates `THOTD.EXE`, drops `DxWnd/` and helper executables, and verifies SHA-256 hashes of required files:
    - `THOTD.EXE`: `63b57767005e37a21c6955c0f8d58798daff899c28f3b113e9898e36849f42ed`
    - `GAMEBIOS.DLL`: `08660cae4bddf37e4b3cc98a9c131c941675430f5447b8149471e7df22d913ac`
  - Wraps each file in a `blob:` URL with `#/<relativePath>` fragment, marks `.cfg/.dll/.ini/.pal/.tbl` files `eager: true` so `c:\thotd.cfg` is resident in the VFS before `Hod1Gamebios.applyConfigOverlay()` runs, and builds the `cdAudio.trackFiles` map for `Music/Track02.ogg`..`Track12.ogg`.
  - Configures the embedded app with `relativeMouse: false`, `hod1Gamebios: { p1: 5, p2: 6, freePlay: true }`, and `cdAudio: { trackFiles: trackMap, firstTrack: 1, lastTrack: 12, dataTracks: [1], drive: 'D', volumeLabel: 'HOTD' }`.
- **`start()` / `stop()` / `dispose()`**:
  - Mounts a hidden same-origin iframe loading `berrry/index.html?app=hod1_local`, copies `#screen` into the host 640x480 canvas each animation frame, and bridges `WineAudioOutput` into the host `AudioContext`.
  - Calling `stop()` or `dispose()` while `start()` is awaiting `waitForGuest()` immediately cancels the pending wait and rejects `start()` cleanly.
- **`setInput(slot, input)`**:
  - Converts 16-bit `aimX`/`aimY` (`0..65535`) to normalized `[0, 1]` coordinates and forwards `{ x, y, trigger: input.trigger || input.reload, start: input.start, offscreen: input.reload }` to `hod1Input.set(slot, ...)`.
  - When `slot === 1`, also dispatches absolute DOM `mousemove`, `mousedown`, and `mouseup` events on the iframe's `#screen` canvas for primary trigger clicks (`input.trigger && !input.reload`), allowing the outer Activity or demo page to click through Title -> Main Menu -> Arcade without raw iframe pointer interaction.


## Menu hand (`runtime/hod1/src/menu-hand.ts`)

The main-menu skeleton hand is **not** drawn at the Windows cursor. The game drains the DirectInput relative-mouse queue and integrates those deltas into its own counter (guest `0xD5A970` / `0xD5A974`, clamped to `0..637` x `0..477`), which restarts at `(5, 5)` whenever a menu opens. berrry's pointer is absolute, so the hand and the pointer only agree if the pointer was at `(5, 5)` when the menu appeared; otherwise the hand sits at a constant offset (for example `(-315, -235)` from a centred pointer) until an edge clamps it. Gameplay is unaffected because it aims through the absolute `GAMEBIOS` gun.

`MenuHandSync.tick()` runs once per animation frame, reads the counter and berrry's GetDeviceState accumulators out of guest memory (addresses of the one hash-verified `THOTD.EXE`, translated with the runtime's guest base), and feeds the missing difference back as one more relative delta so the game's clamp and its second copy of the position stay consistent. It follows these rules:

- **Nothing is judged while motion is in flight.** Every pointer move is added to the accumulators, the game takes them at its own poll and adds them to its counter a frame or so later (20-55 ms measured on the real game). Comparing the cursor with the lagging counter during that time would apply the pointer's own movement a second time (the c7d8795 overshoot into the corner, and `(0, 0)` after an outer resize). So an error counts only once the pointer, the accumulators and the hand have all been unchanged for `QUIET_MS` (100 ms, longer than the measured latency); a short-lived error is never confirmed by seeing it twice, because a trailing hand shows the same error on every frame of a steady sweep.
- **What is left after the quiet period is a real offset** and is corrected with exactly the missing delta. This is the entry offset from the title click (hand at `(5, 5)`), including the case where the pointer keeps moving afterwards: the correction follows once the motion stops.
- **One correction at a time.** While a correction is in flight (the hand has not moved) no second one is queued; a game that never consumes them gets a bounded number of retries.
- **`(0, 0)` is only the title screen until a menu hand has been seen.** After that it is a real position and is corrected like any other.
- **Gameplay and P2 are untouched.** Nothing is queued while the play-state word (`0xD9F05C`) is `5`; P2 never touches the relative queue.
---

## Verification & Smoke Testing

```powershell
# Typecheck and run adapter lifecycle unit tests
npm --prefix runtime run typecheck
npm --prefix runtime test

# Run headless Chrome smoke test (non-isolated, default Discord Activity mode)
node runtime/demo/smoke.mjs --game "C:/#Generals/game-porting-toolkit/recovered/original-hod1-static-audit-20261023/payload/app" --port 8129

# Run headless Chrome smoke test (cross-origin isolated COOP/COEP mode)
node runtime/demo/smoke.mjs --game "C:/#Generals/game-porting-toolkit/recovered/original-hod1-static-audit-20261023/payload/app" --isolate --port 8130
```
