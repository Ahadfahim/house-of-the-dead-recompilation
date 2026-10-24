# Original HOD1 Discord Activity contract

This is an integration contract for a future browser runtime of **the original House of the Dead 1**. It does not claim that a browser runtime, Discord app, or multiplayer game already exists. Two desktop players are a provisional proof target. Static audit identifies a 1998 Windows x86 `THOTD.EXE`, but the first official Boxedwine web boot failed before a recognizable game frame. See [original HOD1 scope](ORIGINAL_HOD1.md).

## Ownership boundary

The Activity is a top-level single-page app. It owns the Embedded App SDK handshake, Discord identity UI, local file selection, input normalization, viewport, Web Audio unlock, transport connection, and lifecycle. A game-runtime adapter owns loading authorized local original-game data, advancing the game, producing video/audio, and releasing its resources. The adapter must not import or call Discord APIs. Discord [recommends a top-level SPA](https://github.com/discord/discord-api-docs/blob/main/developers/activities/how-activities-work.mdx), with a nested engine or runtime communicating through the host when needed.

The following is a **target adapter if the selected runtime exposes frame stepping and media buffers**. It is not a required API for the present Boxedwine launch experiment:

```ts
interface OriginalGameRuntime {
  load(source: File | Blob | ReadableStream<Uint8Array>): Promise<{
    width: number; height: number; frameRate: number;
    buildHash: string; assetHash: string;
    inputCapabilities: string[];
  }>;
  start(options: { mode: string; playerSlots: number; seed?: number }): Promise<void>;
  step(frame: number, inputs: PlayerInput[]): Promise<{
    videoFrame: ImageBitmap | Uint8Array;
    audioFrames?: Float32Array[];
    stateHash?: string;
  }>;
  stop(): Promise<void>;
  dispose(): Promise<void>;
}
type PlayerInput = {
  slot: number; aimX: number; aimY: number;
  trigger: boolean; reload: boolean; start: boolean; coin?: boolean;
};
```

The adapter can report only capabilities the original runtime has demonstrated. A preliminary iframe launcher may expose boot/status/log/error messages without `step`, framebuffer, audio-buffer, state hash, or save/restore access. No caller may infer gameplay from bridge readiness or a DirectDraw call. Audit native frame cadence, input ports, audio format, and state hashing before fixing a gameplay API. The host should expose `runtimeUnavailable` until original gameplay is proven; an offline test fixture must be visibly labeled as a fixture. The user selects local assets via browser APIs; the Activity does not silently upload game files to a server. Validate required files and version hashes before play. If media buffers become available, the host can render to canvas, unlock audio after a user gesture, and release buffers, workers, audio, and file handles on stop.

For a nested Boxedwine proof page, keep a small versioned `postMessage` bridge: the host sends `host:init` with `protocol: 'hod1-runtime/v1'` and a fresh nonce after iframe load; the child may answer with `runtime:ready`, `runtime:status`, `runtime:log`, or `runtime:error`, echoing the protocol and nonce. `runtime:ready` means the bridge is connected, **not** that `THOTD.EXE` booted or that gameplay rendered. Both sides validate the exact expected origin, message source window, protocol, nonce, type, and payload; send with an exact `targetOrigin`, never `*`. The iframe can initially carry diagnostics only. Add gameplay input or media messages only after their runtime capabilities are demonstrated; avoid passing OAuth tokens, game files, or secrets through diagnostic messages.

Map pointer coordinates to the actual game viewport after letterboxing and DPI scaling. Clamp and quantize aim to normalized fixed-point values, then send aim and trigger/reload **edge transitions** with player slot and game frame. Raw DOM pixels and wall-clock event timing are unsuitable across clients. This preserves distinct light-gun cursors if the original game supports them. Keyboard/controller bindings use the same logical input packet. Do not assume mobile touch support.

## Identity and room admission

The host constructs `DiscordSDK(clientId)`, awaits `ready()`, requests the minimum `identify` scope with `commands.authorize({response_type: 'code', ...})`, posts the one-time code to `/api/token`, then calls `commands.authenticate({access_token})`. Only the application backend holds the OAuth client secret and exchanges the code at Discord's token endpoint. Keep the access token in memory and avoid logs. This follows Discord's [Activity tutorial](https://github.com/discord/discord-api-docs/blob/main/developers/activities/building-an-activity.mdx) and [SDK reference](https://github.com/discord/discord-api-docs/blob/main/developers/developer-tools/embedded-app-sdk.mdx). The returned user supplies the native Discord display name/avatar; no separate account is needed for this proof.

Use SDK `instanceId` as the ephemeral room key. Discord says all joiners of an Activity instance share this ID, and a new launch after all participants leave receives a new one. `getActivityInstanceConnectedParticipants()` plus `ACTIVITY_INSTANCE_PARTICIPANTS_UPDATE` supplies roster UI and join/leave changes. The app server owns player-slot assignment and duplicate-tab/full-room policy. Participants are presence, not game-state synchronization. See Discord's [multiplayer guide](https://github.com/discord/discord-api-docs/blob/main/developers/activities/development-guides/multiplayer-experience.mdx).

Before granting a gameplay WebSocket ticket, the backend checks the user token with Discord's API and uses the app's bot token to query `GET /applications/{application_id}/activity-instances/{instance_id}`. Require the expected application and the user's ID in that instance's `users` array. Bind a short-lived session ticket to `(application ID, instance ID, Discord user ID, slot)` and revalidate on reconnect/expiry. Treat client-provided SDK context as untrusted: Discord explicitly documents the [instance API admission check](https://github.com/discord/discord-api-docs/blob/main/developers/activities/development-guides/multiplayer-experience.mdx#preventing-unwanted-activity-sessions) and warns that [client data can be falsified](https://github.com/discord/discord-api-docs/blob/main/developers/activities/development-guides/networking.mdx#security-considerations). Escape display names in the UI.

## Proxy and transport

Discord embeds the Activity under `{clientId}.discordsays.com`. Configure URL mappings in the Developer Portal: `/` to the HTTPS SPA/assets origin and, only if separate origins are needed, `/api` and `/ws` to the backend. Mapping targets omit schemes and point to directories; order longer overlapping prefixes before `/`. Use relative `/api/...` requests and a same-proxy `wss://{clientId}.discordsays.com/ws` socket. Test under the Discord proxy because its CSP blocks arbitrary outside domains, including hard-coded package endpoints. Prefer explicit mapped URLs; SDK `patchUrlMappings` can rewrite `fetch`, WebSocket, and XHR globally and has possible side effects. Discord's [local-development guide](https://github.com/discord/discord-api-docs/blob/main/developers/activities/development-guides/local-development.mdx) defines URL mapping and CSP behavior.

Discord's current [networking guide](https://github.com/discord/discord-api-docs/blob/main/developers/activities/development-guides/networking.mdx) supports WebSockets through the Activity proxy, says WebTransport is pending, and does not support WebRTC. The Embedded App SDK provides client RPC, identity, participant events, and launch context; the game must implement its **own** ordered input/state protocol over a mapped WebSocket. The backend handles room admission, sequence numbers, version/hash checks, timeouts, backpressure, and cleanup. A single SPA/API/WS origin is the simplest proof deployment. HTTPS localhost override can test the SDK on desktop, but proxy URL mapping should be exercised before acceptance; a plain browser tab cannot prove Discord RPC.

## Shared-game decision gate

For an emulator or native recompilation with repeatably identical state on two clients, first test frame-numbered input relay: each client runs the same original data/build and seed, receives both players' logical inputs for frame N, advances exactly once, and compares periodic state hashes. Add bounded input delay or stall for late packets. Pass only after deterministic replay on two desktop browsers across meaningful gameplay, including pointer input, RNG, timers, audio callbacks, and game I/O. Browser floating-point differences or asynchronous behavior may invalidate this route.

If determinism fails, one authoritative simulation can accept both users' frame-tagged inputs and send state snapshots **only if** the runtime exposes state extraction and application. A framebuffer/audio-only runtime would instead need media streaming, with materially different latency, server cost, and design; it is a separate feasibility decision. An experimental host media-streaming transport in another branch tests plumbing but proves neither original HOD1 boot/gameplay nor the final synchronization model. Discord SDK does not implement either game-sync strategy. The final mode is chosen from original-game evidence, not from the existence of a Discord room.

## Acceptance boundaries

1. Offline host checks show launch/status/stop, safe iframe lifecycle, viewport-to-logical aim mapping, trigger/reload edges, and teardown with a clearly labeled test adapter. `step` and audio-buffer checks apply only if the eventual original runtime exposes those capabilities. Fixture checks do not establish original gameplay.
2. Live Discord development test: two authorized desktop users in one Activity share `instanceId`, show correct Discord identity/roster, and obtain distinct server-assigned slots. Separate Activity instances are isolated. Backend rejects forged or expired identity, wrong app/instance, and nonparticipant socket admission; secrets stay server-side.
3. Bundle, local assets, API, and WSS requests work under configured URL mappings/CSP; participant departure and reconnect are observed. No supplied game file is uploaded by default.
4. **Original-game proof:** the same validated original data/build produces recognizable original frames and audio in both clients; each player's real aim/trigger affects its assigned in-game input in one shared run. Recorded frame/input ordering and state hashes establish convergence, or an authoritative path demonstrates corrected shared state. A shell, test fixture, or unrelated game does not satisfy this criterion.
5. Record exact browser/Discord clients, original file hashes, runtime build, frame/performance evidence, test results, and failures. Keep final platform and player-count decisions open until the user selects them.

Live acceptance needs a Discord developer application with Activities enabled, client ID, server-held client secret and bot token, URL mapping and reachable HTTPS/WSS origin, plus two eligible Discord test users. The [official tutorial](https://github.com/discord/discord-api-docs/blob/main/developers/activities/building-an-activity.mdx) documents setup and development-team access. None is evidenced in this repository; source work and offline host tests can proceed before this external test gate. Do not commit credentials or create an app/deployment solely from this contract.
