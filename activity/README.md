# HOD1 Discord Activity (host-streaming shell)

An engine-independent Discord Activity for two-player co-op. It does **not** contain proprietary game data. One participant (the **host**, elected by the server) runs the game runtime in their own browser; everyone else receives the host's encoded video and audio and sends their input back. The game data comes from an administrator-configured **hosted game pack** on the room server (see [Hosted game data](#hosted-game-data)); it is never part of this repository or the client bundle, and it is downloaded only by the elected host.

Status: the shell, protocol, room server, client, hosted-asset download/cache, and `OriginalHod1RuntimeAdapter` wiring are complete and tested. The start card offers **Play** (hosted data, no folder picker), **Join as viewer only**, and under *Development options* the explicitly **labeled fixture** (`TEST FIXTURE - not the game`) and a **local-folder** fallback (`showDirectoryPicker` / `webkitdirectory`) for development. The original runtime dynamically loads `/runtime/hod1/index.js` and boots `/runtime/berrry/` in a same-origin hidden iframe. Nothing here has been run inside Discord yet (no Discord application was created); see [Verification](#verification).

```
host browser                         room server (Node)                guest / spectator browsers
+---------------------+   video     +-------------------+   video     +-----------------------+
| RuntimeAdapter      |  audio ---> | rooms by instance | ----------> | WebCodecs decode      |
| canvas + audio node |  (binary)   | host election     |  per-client | canvas + AudioWorklet |
| VideoEncoder H.264  |             | slot assignment   |  backpressure                       |
| AudioEncoder Opus   | <-- input   | input stamping    | <---------- | local crosshair       |
+---------------------+   (slot 2)  +-------------------+   input     +-----------------------+
```

## Layout

| Path | Purpose |
| --- | --- |
| `shared/` | Binary wire protocol (header + payloads), input record, close codes. TypeScript source consumed by both sides. |
| `server/` | Node 20+, Express + `ws`. OAuth code exchange, instance admission, tickets, rooms, relay, backpressure, `/runtime/*` static mounting. |
| `client/` | Vite + TypeScript SPA. Discord SDK handshake, runtime adapter (`OriginalHod1RuntimeAdapter` + `FixtureRuntime`), hosted game-data loader and cache (`src/hosted/`), host streamer, guest viewer, input. |
| `scripts/dev.mjs` | Runs the server (dev mode) and the Vite dev server together. |

## Quick start

Requires Node 20.19 or newer.

```bash
cd activity
npm ci
npm run build     # type-checks everything, bundles the server, builds the client
npm test          # vitest: protocol, rooms, admission, backpressure, DEV-mode relay, input, runtime sources & wiring
npm run dev       # server on 127.0.0.1:8787 (INSECURE dev mode) + client on http://127.0.0.1:5173
```

To run the **Original The House of the Dead (1998 PC)**:
1. Build and stage the runtime bundle from the repository root (`bash scripts/build-runtime.sh`), which populates `runtime/dist/berrry/` and `runtime/dist/hod1/` (or set `HOD1_RUNTIME_DIST` to a staged `runtime/dist` directory).
2. Prepare a hosted game pack and set `HOD1_GAME_PACK_DIR` (see [Hosted game data](#hosted-game-data)).
3. Open the Activity and click **Play**. No folder picker is involved.

### Local two-tab dev flow (no Discord)

1. `npm run dev`.
2. Tab A: open `http://127.0.0.1:5173/?user=alice&name=Alice` and click **Play** (needs a staged `runtime/dist` and `HOD1_GAME_PACK_DIR`; for no game at all use *Development options* > **TEST FIXTURE - not the game**). The server elects Alice host, her browser downloads/restores the game data, and the stream starts. Alice is Player 1.
3. Tab B: open `http://127.0.0.1:5173/?user=bob&name=Bob` and click **Play** as well (or **Join as viewer only**). Bob is not elected, downloads nothing, and becomes Guest, Player 2: the stream appears, the stats overlay shows rtt/fps/decode queue, and the cyan crosshair follows the pointer. Left click fires, right click reloads, Enter/Space is start.
4. Tab C with another `?user=` is a spectator. Close tab A: the server elects the next capable participant, who then downloads (or restores from cache) the game data and takes over hosting.

Keep the host tab visible while testing: browsers throttle hidden tabs. The fixture and the capture loop use timers as well as `requestAnimationFrame`, but a runtime that depends only on `requestAnimationFrame` pauses (and the stream freezes) when the host tab is hidden.

Dev identities come from the query string and are only honored when the build and the server are both in dev mode (see [Dev mode](#dev-mode-insecure)).

## Hosted game data

Players never pick a folder: **Play** downloads the game from the room server, caches it in the browser, and loads it into the existing runtime as a folder-like `FileList` (`webkitRelativePath` `HOD1/<path>`), so the runtime's own file filtering and SHA-256 verification of `THOTD.EXE` / `GAMEBIOS.DLL` still apply.

**Administrator (private local preview).** Generate a pack from a folder that holds the original `THOTD.EXE`, outside this repository, then point the server at it:

```bash
node scripts/prepare-game-assets.mjs --source <folder with THOTD.EXE> --out <pack dir outside the repo>
HOD1_GAME_PACK_DIR=<pack dir> npm run dev        # or npm start with the production variables
```

The script copies only game files (it skips `DxWnd/`, every `.EXE` except `THOTD.EXE`, dotfiles, `Thumbs.db`, symlinks), hashes them, and writes `<pack>/manifest.json` (schema, version, per-file size and SHA-256, **no host paths**) plus `<pack>/files/`. It refuses an output inside the repository, a non-empty directory that is not an earlier pack, and never deletes anything. Re-running over a pack only overwrites same-named files and rewrites the manifest.

**Server.** `GET /api/game-assets/manifest` returns the manifest; `GET /api/game-assets/v/<version>/<path>` returns one file (byte ranges supported; the version is in the URL, and the response is `private, no-cache` with `Vary: Authorization` and an ETag, so it is revalidated rather than shared-cached). Only exact paths listed in the manifest are served; the file system location comes from the validated manifest, never the request, symlinks and size drift are rejected at startup, and encoded traversal (`..%2f`, `%5c`, NUL) gets a 404. Without `HOD1_GAME_PACK_DIR` the routes answer `game_assets_not_configured`; a broken pack answers 503 with a relative-path message. **Authorization.** Both routes require `Authorization: Bearer <asset grant>` (never a query parameter). The client obtains a grant with `POST /api/assets/grant {access_token, instance_id}`, which runs the same checks as `/api/session` (token belongs to this Discord application, resolves the user, user is a participant of the activity instance; throttled) and returns a short-lived server-signed grant bound to application, instance, user and pack version. It is separate from the single-use WebSocket ticket (different purpose and signing domain, so neither works as the other), is held in memory only, is renewed by the client before it expires and once after a 401, and a guest uses it only for the manifest while the elected host downloads the files. Missing, malformed, tampered, expired, wrong-application or wrong-pack grants get 401 (`Cache-Control: no-store`) before any file is touched, including for HEAD, range and conditional requests. The only bypass is `HOD1_DEV=1` combined with a direct loopback request (loopback peer, no proxy headers, loopback `Host`/`Origin`); being on a loopback address alone never skips authorization, because tunnels connect from 127.0.0.1. This restricts the routes to participants of a verified activity instance; it is not DRM or an entitlement/licence check.

**Client.** `client/src/hosted/` validates the manifest (untrusted input), downloads files a few at a time with progress, retries transient failures, checks size and SHA-256 before use, and stores verified files in Cache Storage under `hod1-assets-<version>` (older versions are dropped; only caches with that prefix are touched). Caching is best effort: blocked storage, an estimate too small for the pack, or `QuotaExceededError` only disables caching for the session and the launch continues. A changed pack mid-download (HTTP 404 for the old version) re-reads the manifest once.

**Who downloads.** Clicking Play creates the audio context (it needs the click), checks that the server offers game data, then joins the room declaring only that it *can* host. The server elects the earliest-joined capable member (unchanged room rules), and only that client downloads the data and starts the game. Guests and spectators never download. If the elected client fails to load (offline, integrity, no runtime), it reconnects declaring it cannot host, so the server elects the next candidate, and shows a "Try hosting again" button. Re-election after a host leaves makes the new host download (or restore from cache) at that moment.

Local-folder and fixture hosting remain under *Development options*; they load before joining, as before.

## Environment variables

Copy `.env.example` to `.env` (git-ignored) or use your host's secret store. The server reads `.env` from its working directory or from `activity/` if present; real environment variables always win. **Never commit real secrets.**

| Variable | Required | Meaning |
| --- | --- | --- |
| `DISCORD_CLIENT_ID` | production | Application ID. Also the application ID tickets are bound to. |
| `DISCORD_CLIENT_SECRET` | production | OAuth client secret. Server-side only. |
| `DISCORD_BOT_TOKEN` | production | Bot token of the same application, for `GET /applications/{id}/activity-instances/{instance}`. |
| `HOD1_TICKET_SECRET` | recommended | 16+ chars, HMAC key for session tickets. If unset a random per-process key is used (tickets do not survive a restart or work across several server instances). |
| `HOD1_TICKET_TTL_SECONDS` | no | Ticket lifetime, default 60. Tickets are single use. |
| `HOD1_ASSET_GRANT_TTL_SECONDS` | no | Game-data grant lifetime, default 600 (minimum 30). The client renews it during a long download. |
| `PORT`, `HOST` | no | Default `8787` and `0.0.0.0` (`127.0.0.1` in dev mode). |
| `HOD1_ALLOWED_ORIGINS` | no | Comma-separated WebSocket `Origin` allow-list, e.g. `https://<client-id>.discordsays.com`. Empty means no Origin check (the ticket is still required). |
| `HOD1_STATIC_DIR` | no | Built client directory to serve. Defaults to `../client/dist` next to the server. |
| `HOD1_RUNTIME_DIST` | no | Staged runtime directory containing `berrry/` and `hod1/`, mounted at `/runtime/berrry` and `/runtime/hod1`. Defaults to `../../runtime/dist` (`<repoRoot>/runtime/dist`). |
| `HOD1_GAME_PACK_DIR` | for Play | Pack generated by `scripts/prepare-game-assets.mjs` (outside the repository). Enables `/api/game-assets/*`. Unset: Play reports that no hosted game data is configured. |
| `HOD1_BACKPRESSURE_BYTES` | no | Per-client buffered bytes before delta video frames are dropped, default 131072. |
| `HOD1_MAX_ROOMS`, `HOD1_MAX_ROOM_MEMBERS` | no | Limits, default 200 and 50. |
| `HOD1_DEV` | dev only | `1` enables [dev mode](#dev-mode-insecure). |
| `VITE_DISCORD_CLIENT_ID` | no | Build-time client ID for the SPA. If unset the SPA asks the server at `/api/config`. |

## Discord Developer Portal setup

Do this in your own application (one has not been created for this repository):

1. **Activities**: enable Activities, and add your test users as application testers while it is private.
2. **OAuth2**: note the client ID and secret. The Activity only requests the `identify` scope.
3. **Bot**: create the bot user and copy its token (used only for the instance-membership check).
4. **Activities > URL Mappings** (targets are host names without a scheme; put longer prefixes before `/`):

   | Prefix | Target |
   | --- | --- |
   | `/api` | `your-server.example.com` |
   | `/ws` | `your-server.example.com` |
   | `/` | `your-client.example.com` (the static SPA origin) |

   The simplest deployment is one origin: run the server (it serves `client/dist` and `/runtime/*` too) and map `/`, `/api` and `/ws` all to it.
5. Launch the Activity from a voice channel. The SPA talks to relative `/api/...` and `wss://{client-id}.discordsays.com/ws`, so Discord's proxy and CSP are respected. No third-party domains are loaded (the SDK is bundled, fonts are system fonts, AudioWorklets are served from the same origin, avatars are not fetched).

Discord supports WebSockets through the proxy but not WebRTC, which is why the stream is carried over the WebSocket.

## Protocol

Binary WebSocket frames, big-endian: `type u8 | flags u8 | seq u32 | timestamp u32 | payload length u32 | payload` (14-byte header).

| Type | Dir | Payload |
| --- | --- | --- |
| 1 hello | client to server | JSON `{protocol, hasRuntime, runtimeLabel?}` |
| 2 role | server to client | JSON `{role, slot, userId, hostUserId}` |
| 3 roster | server to client | JSON list of members with role, slot, runtime label |
| 4 keyframe-request | guest/server to host | empty |
| 5 video-config | host to room | JSON `{codec, width, height, frameRate}` |
| 6 video-chunk | host to room | encoded chunk; flag bit 0 = keyframe |
| 7 audio-config | host to room | JSON `{codec: "opus", sampleRate, channels}` |
| 8 audio-chunk | host to room | encoded Opus packet |
| 9 input | guest to host (via server) | 7 bytes: slot, buttons, edges, aimX u16, aimY u16 |
| 10 ping / 11 pong | client / server | empty, timestamp echoed |
| 12 error | server to client | JSON `{code, message}` |

## Roles, slots and server rules

- The first admitted client that declares `hasRuntime` is the **host**: slot 1. The first other member is the **guest**: slot 2. The rest are spectators. When the host leaves, the earliest remaining member with a runtime is elected; a sitting guest keeps slot 2 unless it becomes host.
- One connection per Discord user: a newer connection replaces the older one (close code 4409).
- Admission: `POST /api/token` exchanges the OAuth code (client secret stays on the server). `POST /api/session` verifies the access token with `GET /users/@me`, verifies the user is in the instance's `users` list with `GET /applications/{id}/activity-instances/{instance}` using the bot token, then issues an HMAC ticket bound to (application, instance, user), valid 60 s and single use. The WebSocket upgrade is refused without a valid ticket, so reconnects re-run the whole check.
- Input is relayed to the host only, and the server **overwrites the slot byte** with the sender's assigned slot. Spectator input and non-host media are dropped.
- Media backpressure is per client: above a buffered-bytes threshold delta frames are dropped, keyframes are kept, and the host is asked for a keyframe; after one dropped delta all later deltas are dropped for that client until a keyframe arrives. Audio is dropped at twice the threshold. A client far over the hard limit is disconnected (code 4413). Late joiners get cached configs and trigger a keyframe request.
- Heartbeat (ws ping every 15 s), a hello timeout (10 s), frame-size limits for non-hosts, per-client input rate limits, and room cleanup when empty.

### Dev mode (INSECURE)

`HOD1_DEV=1` makes the server accept `?devUser=&devName=&instanceId=` identities with **no Discord check**. It is refused at startup unless `HOST` is `localhost`/loopback (default `127.0.0.1`), additionally refuses non-loopback peers per connection, and logs an INSECURE warning at startup and on every use. In the SPA the matching fallback is compiled in only for `vite` (development mode) or a build made with `VITE_HOD1_DEV=1`; normal production builds contain no dev identity code.

## Runtime adapter (for the real game)

`client/src/runtime/types.ts` defines the boundary. The adapter must not import Discord APIs.

```ts
type RuntimeSource = FileSystemDirectoryHandle | FileList; // hosted cached files or a diagnostic local folder

interface RuntimeAdapter {
  readonly info: RuntimeInfo;                    // label, isFixture, width, height, frameRate
  load(source: RuntimeSource, context: { audioContext: AudioContext }): Promise<RuntimeInfo>;
  start(): Promise<void>;
  stop(): Promise<void>;
  dispose(): void;                               // release audio nodes, workers, buffers, file handles
  getCanvas(): HTMLCanvasElement;
  getAudioNode(): AudioNode | null;
  setInput(slot: 1 | 2, input: PlayerInput): void;   // aimX/aimY 0..65535, trigger, reload, start
  setOverlay?(painter: OverlayPainter | null): void;  // optional, see below
}
```

- `runtime/source.ts` has `pickGameFolder()` (File System Access API, falling back to a `webkitdirectory` input), and `walkSource()` / `findEntry()` that list files identically for both source kinds. Files are read in the browser only; nothing is uploaded.
- `runtime/original.ts` defines `OriginalHod1RuntimeAdapter`, registered by default in `runtime/registry.ts`. It dynamically imports `/runtime/hod1/index.js` and configures `Hod1Runtime` with `baseUrl: '/runtime/berrry/'`. If the runtime bundle is not staged yet, `load()` throws an actionable `RuntimeUnavailableError` explaining how to build it (`bash scripts/build-runtime.sh`).
- **Overlay hook.** A real light-gun game draws no cursor. If the adapter implements `setOverlay`, the Activity hands it a painter and the adapter calls it after drawing each frame into its 2D canvas, so the host's picture (and therefore the stream) contains a crosshair for every active slot. Adapters that cannot expose a 2D context (WebGL) omit it, and the Activity composites the canvas plus crosshairs on its own surface; such a runtime must keep its drawing buffer readable (`preserveDrawingBuffer`).
- **Local crosshair.** The guest additionally draws its own crosshair immediately from its pointer (no network delay), using the same letterbox geometry as input mapping. The host-baked crosshair for the guest's slot arrives one round trip later and trails slightly while the pointer moves, then coincides. A future protocol revision that carries aim out of band would let guests suppress that echo; the protocol was kept as specified here.

## Fixture versus real

| Piece | Status |
| --- | --- |
| Protocol, server, admission, rooms, relay, backpressure | Real implementation, covered by tests. |
| Discord SDK handshake, token exchange, instance check | Real code paths; exercised only against mocked Discord APIs, never against Discord itself. |
| WebCodecs host encode / guest decode, Opus AudioWorklet path, input mapping, local crosshair | Real; exercised with the original game in two desktop Chrome processes and separately with the fixture (see below). |
| `FixtureRuntime` ("TEST FIXTURE - not the game") | Test pattern, shot flashes, test tone. Proves plumbing only. It says nothing about the original game, its determinism, or its performance. |
| `OriginalHod1RuntimeAdapter` ("Original The House of the Dead (1998 PC) on berrry-wine") | Wired via `registerOriginalRuntime` to `/runtime/hod1/index.js` and `/runtime/berrry/` (served from `runtime/dist` or `HOD1_RUNTIME_DIST`). |

## Verification

- `npm ci && npm run build && npm test && npm run typecheck` from `activity/`: 227 unit tests, type checks and production build passed on 2026-10-24.
- **Genuine original game, hosted Play:** two separate desktop Chrome 155 processes passed 36 checks on local loopback. Both players clicked **Play**, with no folder chooser or hidden file input. Only the elected host downloaded the 211 game files (255,888,866 payload bytes); the guest downloaded none. All 211 persisted files matched the manifest's SHA-256 and size. A warm relaunch in the same browser profile booted the same original EXE/WASM with zero game-file requests or bytes transferred.
- That genuine run also verified independent aim and ammunition, each player's own reload, Player 2 pause/resume, changing decoded video at about 30 fps, non-silent decoded game audio, guest socket reconnect with working controls/audio/video, and no duplicate streaming resources or uncaught exceptions.
- **Genuine failure regressions:** account replacement during a paused download passed 7 checks (download aborted before release, no stale runtime or encoders); same-size cached-palette corruption passed 6 checks (one repair download, correct bytes in the running game); a failed host download passed 7 checks (next Play participant became host, original host received genuine gameplay audio/video as Player 2).
- **Earlier fixture-only transport check:** desktop Chromium encoded H.264 baseline `avc1.42001f` at 30 fps (VP8 fallback), relayed Opus audio with a ~45 ms guest buffer, decoded at 30 fps, relayed slot-2 aim, and showed the waiting state after losing the host. The fixture remains explicitly labeled and does not supply the genuine-game evidence above.
- Not verified: running inside Discord (proxy URL mappings, CSP, SDK RPC and cache persistence), genuine play with additional spectators, Firefox/Safari WebCodecs differences, behavior on a congested real network, or timestamp-based A/V alignment (see gaps).

Run the genuine hosted checks after preparing the private game pack and staging the public runtime. From `activity/`:

```sh
npm run accept:original -- --hosted --game-pack "<private-pack>" --runtime-dist "<runtime-dist>" --out "<new-external-evidence-directory>"
```

Repeat with `--scenario replaced-host`, `--scenario cache-corruption`, or `--scenario failed-host` for the three controlled failure gates. Every run needs a new evidence directory outside the source checkout: its screenshots contain game imagery. These checks start their own loopback server and isolated Chrome profiles. The separate local-folder diagnostic remains available through `npm run accept:original -- --game "<original-game-folder>" --runtime-dist "<runtime-dist>" --out "<another-new-external-directory>"`.

## Known gaps

- The host sends one encoded stream to the room server over one WebSocket. The server relays it to each viewer, so server egress scales with viewer count.
- No timestamp-based A/V sync: audio plays from a ~60 ms jitter buffer and video is drawn as soon as decoded.
- The host tab must stay open; there is no host-reconnect grace period. When hosting passes to another eligible Play participant, that browser boots a fresh game. Game state is not migrated, so re-election does not preserve the current stage or player progress.
- The server is a single process; tickets and rooms are in memory.
- Avatars are not displayed (Discord's CDN needs its own URL mapping).
- `npm audit` reports `zod` (a dependency of `@discord/embedded-app-sdk`) with no upstream fix; it is client-side and validates messages from Discord's own host window.
- Browsers need WebCodecs (`VideoEncoder`/`VideoDecoder`, plus `AudioEncoder`/`AudioDecoder` for sound). Without them a client can only show an error.
