/**
 * Per-client backpressure policy for host media relay.
 *
 * Video is predictive: once one delta frame is dropped for a client, every
 * later delta frame is undecodable for it until the next keyframe. So the policy
 * is per client and stateful:
 *
 *  - keyframes are forwarded (and clear the "waiting for keyframe" state) unless
 *    the socket buffer is already above half the hard limit; then the keyframe
 *    is dropped and re-requested, so one capped keyframe can never push a
 *    draining client over the hard limit;
 *  - when a client's socket buffer is above the drop threshold, delta frames are
 *    dropped, the client is marked as waiting, and the host is asked for a
 *    keyframe (retried at most once per keyframeRetryMs while still waiting);
 *  - while waiting, further delta frames are dropped without checking the buffer;
 *  - audio packets are independent, so they are only dropped above a higher
 *    threshold and never need a keyframe;
 *  - control messages (configs) are always forwarded;
 *  - above the hard limit the client is too slow to keep up and is disconnected.
 */

export type MediaKind = 'control' | 'keyframe' | 'delta' | 'audio';

export interface BackpressureConfig {
  /** Buffered bytes above which delta frames are dropped. */
  dropThresholdBytes: number;
  /** Buffered bytes above which audio packets are dropped. */
  audioDropThresholdBytes: number;
  /** Buffered bytes above which the client is disconnected. */
  hardLimitBytes: number;
  /** Minimum milliseconds between keyframe requests caused by one waiting client. */
  keyframeRetryMs: number;
}

export interface ClientMediaState {
  /** True until a keyframe has been delivered; deltas are useless before that. */
  needsKeyframe: boolean;
  lastKeyframeRequestAt: number;
  droppedVideo: number;
  droppedAudio: number;
}

export type Decision =
  | { action: 'send'; requestKeyframe: boolean }
  | { action: 'drop'; requestKeyframe: boolean }
  | { action: 'disconnect'; requestKeyframe: false };

export function newMediaState(): ClientMediaState {
  return { needsKeyframe: true, lastKeyframeRequestAt: Number.NEGATIVE_INFINITY, droppedVideo: 0, droppedAudio: 0 };
}

function maybeRequest(config: BackpressureConfig, state: ClientMediaState, now: number): boolean {
  if (now - state.lastKeyframeRequestAt >= config.keyframeRetryMs) {
    state.lastKeyframeRequestAt = now;
    return true;
  }
  return false;
}

export function decideRelay(
  config: BackpressureConfig,
  state: ClientMediaState,
  kind: MediaKind,
  bufferedAmount: number,
  now: number,
): Decision {
  if (bufferedAmount > config.hardLimitBytes) {
    return { action: 'disconnect', requestKeyframe: false };
  }
  switch (kind) {
    case 'control':
      return { action: 'send', requestKeyframe: false };
    case 'keyframe':
      if (bufferedAmount > config.hardLimitBytes / 2) {
        state.needsKeyframe = true;
        state.droppedVideo++;
        return { action: 'drop', requestKeyframe: maybeRequest(config, state, now) };
      }
      state.needsKeyframe = false;
      return { action: 'send', requestKeyframe: false };
    case 'audio':
      if (bufferedAmount > config.audioDropThresholdBytes) {
        state.droppedAudio++;
        return { action: 'drop', requestKeyframe: false };
      }
      return { action: 'send', requestKeyframe: false };
    case 'delta':
      if (state.needsKeyframe) {
        state.droppedVideo++;
        return { action: 'drop', requestKeyframe: maybeRequest(config, state, now) };
      }
      if (bufferedAmount > config.dropThresholdBytes) {
        state.needsKeyframe = true;
        state.droppedVideo++;
        return { action: 'drop', requestKeyframe: maybeRequest(config, state, now) };
      }
      return { action: 'send', requestKeyframe: false };
  }
}
