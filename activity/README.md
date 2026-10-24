# HOD1 Discord Activity (host-streaming shell)

An engine-independent Discord Activity for two-player co-op. It does **not** contain proprietary game data. One participant (the **host**) runs the game runtime in their own browser from their own local files; everyone else receives the host's encoded video and audio and sends their input back. The server never stores or relays game files.

Status: the shell, protocol, room server, client, and `OriginalHod1RuntimeAdapter` wiring are complete and tested. The chooser offers both **Original The House of the Dead** (which dynamically loads `/runtime/hod1/index.js` and boots `/runtime/berrry/` in a same-origin hidden iframe against the host's local game folder) and the explicitly **labeled fixture** (`TEST FIXTURE - not the game`). Nothing here has been run inside Discord yet (no Discord application was created); see [Verification](#verification).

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
| `client/` | Vite + TypeScript SPA. Discord SDK handshake, runtime adapter (`OriginalHod1RuntimeAdapter` + `FixtureRuntime`), host streamer, guest viewer, input. |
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

To host the **Original The House of the Dead (1998 PC)** runtime locally:
1. Build and stage the runtime bundle from the repository root (`bash scripts/build-runtime.sh`), which populates `runtime/dist/berrry/` and `runtime/dist/hod1/` (or set `HOD1_RUNTIME_DIST` to a staged `runtime/dist` directory).
2. In Tab A, click **Host: Original The House of the Dead** and select your local folder containing `THOTD.EXE` and `GAMEBIOS.DLL`.

### Local two-tab dev flow (no Discord)

1. `npm run dev`.
2. Tab A: open `http://127.0.0.1:5173/?user=alice&name=Alice`, click **Host: Original The House of the Dead** (requires a staged `runtime/dist` and your local game folder) or **Host: TEST FIXTURE - not the game**. You become Host, Player 1, and the stream starts.
3. Tab B: open `http://127.0.0.1:5173/?user=bob&name=Bob` and click **Join without a runtime**. You become Guest, Player 2: the stream appears, the stats overlay shows rtt/fps/decode queue, and your cyan crosshair follows your pointer. Left click fires, right click reloads, Enter/Space is start.
4. Tab C with another `?user=` is a spectator. Close tab A to see the room fall back to "waiting for a host"; open a tab that hosts a runtime to elect a new one.

Keep the host tab visible while testing: browsers throttle hidden tabs. The fixture and the capture loop use timers as well as `requestAnimationFrame`, but a runtime that depends only on `requestAnimationFrame` pauses (and the stream freezes) when the host tab is hidden.

Dev identities come from the query string and are only honored when the build and the server are both in dev mode (see [Dev mode](#dev-mode-insecure)).

## Environment variables

Copy `.env.example` to `.env` (git-ignored) or use your host's secret store. The server reads `.env` from its working directory or from `activity/` if present; real environment variables always win. **Never commit real secrets.**

| Variable | Required | Meaning |
| --- | --- | --- |
| `DISCORD_CLIENT_ID` | production | Application ID. Also the application ID tickets are bound to. |
| `DISCORD_CLIENT_SECRET` | production | OAuth client secret. Server-side only. |
| `DISCORD_BOT_TOKEN` | production | Bot token of the same application, for `GET /applications/{id}/activity-instances/{instance}`. |
| `HOD1_TICKET_SECRET` | recommended | 16+ chars, HMAC key for session tickets. If unset a random per-process key is used (tickets do not survive a restart or work across several server instances). |
| `HOD1_TICKET_TTL_SECONDS` | no | Ticket lifetime, default 60. Tickets are single use. |
| `PORT`, `HOST` | no | Default `8787` and `0.0.0.0` (`127.0.0.1` in dev mode). |
| `HOD1_ALLOWED_ORIGINS` | no | Comma-separated WebSocket `Origin` allow-list, e.g. `https://<client-id>.discordsays.com`. Empty means no Origin check (the ticket is still required). |
| `HOD1_STATIC_DIR` | no | Built client directory to serve. Defaults to `../client/dist` next to the server. |
| `HOD1_RUNTIME_DIST` | no | Staged runtime directory containing `berrry/` and `hod1/`, mounted at `/runtime/berrry` and `/runtime/hod1`. Defaults to `../../runtime/dist` (`<repoRoot>/runtime/dist`). |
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
type RuntimeSource = FileSystemDirectoryHandle | FileList; // the user's local game folder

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
| WebCodecs host encode / guest decode, Opus AudioWorklet path, input mapping, local crosshair | Real; exercised in desktop Chromium with the fixture (see below). |
| `FixtureRuntime` ("TEST FIXTURE - not the game") | Test pattern, shot flashes, test tone. Proves plumbing only. It says nothing about the original game, its determinism, or its performance. |
| `OriginalHod1RuntimeAdapter` ("Original The House of the Dead (1998 PC) on berrry-wine") | Wired via `registerOriginalRuntime` to `/runtime/hod1/index.js` and `/runtime/berrry/` (served from `runtime/dist` or `HOD1_RUNTIME_DIST`). |

## Verification

- `npm ci && npm run build && npm test` from `activity/`.
- Manual, desktop Chromium via the dev flow above: host encoded H.264 baseline `avc1.42001f` at 30 fps (VP8 is the fallback), Opus audio over the AudioWorklet path with a ~45 ms guest buffer and no underruns, guest decoded and drew at 30 fps, a guest click arrived at the host with slot 2 and the expected fixed-point aim, and losing the host showed the waiting state.
- Not verified: running inside Discord (proxy URL mappings, CSP, SDK RPC), more than one guest, Firefox/Safari WebCodecs differences, behavior on a congested real network, A/V alignment (see gaps).

## Known gaps

- Host uplink carries one copy of the stream per viewer (no SFU). Fine for 2 players plus a few spectators.
- No timestamp-based A/V sync: audio plays from a ~60 ms jitter buffer and video is drawn as soon as decoded.
- The host tab must stay open; there is no host-reconnect grace period, so a host that drops loses the role to the next runtime holder (or the room waits).
- The server is a single process; tickets and rooms are in memory.
- Avatars are not displayed (Discord's CDN needs its own URL mapping).
- `npm audit` reports `zod` (a dependency of `@discord/embedded-app-sdk`) with no upstream fix; it is client-side and validates messages from Discord's own host window.
- Browsers need WebCodecs (`VideoEncoder`/`VideoDecoder`, plus `AudioEncoder`/`AudioDecoder` for sound). Without them a client can only show an error.
