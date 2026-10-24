import { AIM_MAX, NEUTRAL_INPUT, type PlayerInput } from '@hod1/shared';
import { SLOT_COLORS, drawCrosshair } from '../overlay/crosshair';
import type { OverlayPainter, RuntimeAdapter, RuntimeContext, RuntimeInfo, RuntimeSource } from './types';

export const FIXTURE_LABEL = 'TEST FIXTURE - not the game';

const WIDTH = 640;
const HEIGHT = 480;
const FRAME_RATE = 60;
const SHOT_FLASH_MS = 260;
const TAG_MS = 900;

/** Triangle wave between 0 and span. */
function triangle(value: number, span: number): number {
  const m = value % (2 * span);
  return m <= span ? m : 2 * span - m;
}

interface Flash {
  slot: 1 | 2;
  x: number;
  y: number;
  at: number;
}

/**
 * Offline test fixture, NOT the game. It is an animated test pattern with a test tone that
 * exercises the whole pipeline (canvas capture, WebCodecs, audio, aim mapping, both slots).
 * It draws both slots' aim, shot flashes and reload/start tags. Crosshairs come from the
 * overlay hook when one is installed (that is how a real runtime will be wired) and from a
 * built-in fallback otherwise.
 */
export class FixtureRuntime implements RuntimeAdapter {
  private canvas: HTMLCanvasElement | null = null;
  private ctx2d: CanvasRenderingContext2D | null = null;
  private audio: AudioContext | null = null;
  private out: GainNode | null = null;
  private beep: GainNode | null = null;
  private osc: OscillatorNode | null = null;
  private beatTimer: ReturnType<typeof setInterval> | null = null;
  private nextBeat = 0;
  private raf = 0;
  private fallbackTimer: ReturnType<typeof setInterval> | null = null;
  private lastDrawAt = 0;
  private running = false;
  private startedAt = 0;
  private frames = 0;
  private painter: OverlayPainter | null = null;
  private readonly inputs: Record<1 | 2, PlayerInput> = { 1: { ...NEUTRAL_INPUT }, 2: { ...NEUTRAL_INPUT } };
  private readonly flashes: Flash[] = [];
  private readonly reloadAt: Record<1 | 2, number> = { 1: -1e9, 2: -1e9 };
  private readonly startAt: Record<1 | 2, number> = { 1: -1e9, 2: -1e9 };
  private disposed = false;
  private _info: RuntimeInfo = {
    id: 'fixture',
    label: FIXTURE_LABEL,
    isFixture: true,
    width: WIDTH,
    height: HEIGHT,
    frameRate: FRAME_RATE,
  };

  get info(): RuntimeInfo {
    return this._info;
  }

  async load(_source: RuntimeSource, context: RuntimeContext): Promise<RuntimeInfo> {
    // The fixture needs no game files; the source is ignored on purpose.
    if (this.canvas !== null) return this._info;
    const canvas = document.createElement('canvas');
    canvas.width = WIDTH;
    canvas.height = HEIGHT;
    this.canvas = canvas;
    this.ctx2d = canvas.getContext('2d', { alpha: false });
    this.audio = context.audioContext;
    this.out = this.audio.createGain();
    this.out.gain.value = 0.5;
    this.beep = this.audio.createGain();
    this.beep.gain.value = 0;
    this.beep.connect(this.out);
    this.drawFrame(performance.now()); // a visible first frame even before start()
    return this._info;
  }

  async start(): Promise<void> {
    if (this.running || this.canvas === null || this.audio === null || this.beep === null) return;
    this.running = true;
    this.startedAt = performance.now();
    this.frames = 0;
    const osc = this.audio.createOscillator();
    osc.type = 'sine';
    osc.frequency.value = 440;
    osc.connect(this.beep);
    osc.start();
    this.osc = osc;
    this.nextBeat = Math.ceil(this.audio.currentTime) + 1;
    this.scheduleBeats();
    this.beatTimer = setInterval(() => this.scheduleBeats(), 250);
    const loop = (now: number): void => {
      if (!this.running) return;
      this.drawFrame(now);
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
    // rAF stops in a hidden tab, but a hosting tab keeps playing audio and must keep animating.
    this.fallbackTimer = setInterval(() => {
      const now = performance.now();
      if (this.running && now - this.lastDrawAt > 40) this.drawFrame(now);
    }, 33);
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.raf !== 0) cancelAnimationFrame(this.raf);
    this.raf = 0;
    if (this.beatTimer !== null) clearInterval(this.beatTimer);
    this.beatTimer = null;
    if (this.fallbackTimer !== null) clearInterval(this.fallbackTimer);
    this.fallbackTimer = null;
    if (this.osc !== null) {
      try {
        this.osc.stop();
      } catch {
        // Already stopped.
      }
      this.osc.disconnect();
      this.osc = null;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    void this.stop();
    this.beep?.disconnect();
    this.out?.disconnect();
    this.beep = null;
    this.out = null;
    this.audio = null;
    this.painter = null;
    this.canvas?.remove();
    this.canvas = null;
    this.ctx2d = null;
  }

  getCanvas(): HTMLCanvasElement {
    if (this.canvas === null) throw new Error('FixtureRuntime: load() must run before getCanvas()');
    return this.canvas;
  }

  getAudioNode(): AudioNode | null {
    return this.out;
  }

  setOverlay(painter: OverlayPainter | null): void {
    this.painter = painter;
  }

  setInput(slot: 1 | 2, input: PlayerInput): void {
    const prev = this.inputs[slot];
    const now = performance.now();
    if (input.trigger && !prev.trigger) {
      this.flashes.push({
        slot,
        x: (input.aimX / AIM_MAX) * WIDTH,
        y: (input.aimY / AIM_MAX) * HEIGHT,
        at: now,
      });
      this.blip(slot === 1 ? 660 : 990, 0.07);
    }
    if (input.reload && !prev.reload) {
      this.reloadAt[slot] = now;
      this.blip(220, 0.18);
    }
    if (input.start && !prev.start) {
      this.startAt[slot] = now;
      this.blip(330, 0.12);
    }
    this.inputs[slot] = { ...input };
  }

  // ---- audio ---------------------------------------------------------------------------

  /** One 100 ms beep every second of AudioContext time, scheduled ahead of playback. */
  private scheduleBeats(): void {
    const audio = this.audio;
    const gain = this.beep?.gain;
    if (audio === null || gain === undefined) return;
    while (this.nextBeat < audio.currentTime + 2) {
      const t = this.nextBeat;
      gain.setValueAtTime(0, t);
      gain.linearRampToValueAtTime(0.25, t + 0.01);
      gain.setValueAtTime(0.25, t + 0.09);
      gain.linearRampToValueAtTime(0, t + 0.1);
      this.nextBeat += 1;
    }
  }

  private blip(freq: number, duration: number): void {
    const audio = this.audio;
    if (audio === null || this.out === null) return;
    const osc = audio.createOscillator();
    const gain = audio.createGain();
    osc.type = 'square';
    osc.frequency.value = freq;
    const t = audio.currentTime;
    gain.gain.setValueAtTime(0.3, t);
    gain.gain.exponentialRampToValueAtTime(0.001, t + duration);
    osc.connect(gain);
    gain.connect(this.out);
    osc.start(t);
    osc.stop(t + duration + 0.02);
    osc.onended = () => {
      osc.disconnect();
      gain.disconnect();
    };
  }

  // ---- video ---------------------------------------------------------------------------

  private drawFrame(now: number): void {
    const ctx = this.ctx2d;
    if (ctx === null) return;
    this.lastDrawAt = now;
    const t = (now - this.startedAt) / 1000;
    this.frames++;

    // Background.
    const hue = (t * 20) % 360;
    const bg = ctx.createLinearGradient(0, 0, WIDTH, HEIGHT);
    bg.addColorStop(0, `hsl(${hue}, 45%, 16%)`);
    bg.addColorStop(1, `hsl(${(hue + 80) % 360}, 45%, 9%)`);
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, WIDTH, HEIGHT);

    // Colour bars, so codec colour and chroma problems are visible.
    const bars = ['#c0c0c0', '#c0c000', '#00c0c0', '#00c000', '#c000c0', '#c00000', '#0000c0'];
    const barW = WIDTH / bars.length;
    bars.forEach((c, i) => {
      ctx.fillStyle = c;
      ctx.fillRect(i * barW, 90, barW, 70);
    });

    // Moving elements: a sweeping bar and a bouncing square make dropped frames obvious.
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(((t * 160) % (WIDTH + 40)) - 40, 164, 40, 8);
    const bx = triangle(t * 150, WIDTH - 60);
    const by = 200 + triangle(t * 110, 170);
    ctx.fillStyle = `hsl(${(hue + 180) % 360}, 80%, 60%)`;
    ctx.fillRect(bx, by, 60, 60);

    // Grid for checking aim alignment.
    ctx.strokeStyle = 'rgba(255,255,255,0.12)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = 0; x <= WIDTH; x += 64) {
      ctx.moveTo(x + 0.5, 0);
      ctx.lineTo(x + 0.5, HEIGHT);
    }
    for (let y = 0; y <= HEIGHT; y += 48) {
      ctx.moveTo(0, y + 0.5);
      ctx.lineTo(WIDTH, y + 0.5);
    }
    ctx.stroke();
    ctx.strokeStyle = 'rgba(255,255,255,0.6)';
    ctx.strokeRect(0.5, 0.5, WIDTH - 1, HEIGHT - 1);

    // Banner: this is not the game.
    ctx.fillStyle = '#ffd400';
    ctx.fillRect(0, 0, WIDTH, 52);
    ctx.fillStyle = '#000000';
    ctx.font = 'bold 26px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(FIXTURE_LABEL, WIDTH / 2, 34);
    ctx.font = '13px ui-monospace, Consolas, monospace';
    ctx.fillStyle = '#e8e8e8';
    ctx.textAlign = 'left';
    ctx.fillText(`${WIDTH}x${HEIGHT}  frame ${this.frames}  t ${t.toFixed(1)}s`, 10, 74);

    // Beat indicator in sync with the test tone (audible click track, visible lamp).
    const audio = this.audio;
    const phase = audio !== null ? audio.currentTime % 1 : 0.5;
    ctx.fillStyle = phase < 0.1 ? '#ffffff' : '#333333';
    ctx.beginPath();
    ctx.arc(WIDTH - 24, 74, 9, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#e8e8e8';
    ctx.textAlign = 'right';
    ctx.fillText('440 Hz beep', WIDTH - 40, 78);

    // Per-slot status lines.
    ctx.textAlign = 'left';
    for (const slot of [1, 2] as const) {
      const i = this.inputs[slot];
      ctx.fillStyle = SLOT_COLORS[slot];
      ctx.fillText(
        `P${slot} aim ${i.aimX},${i.aimY}  ${i.trigger ? 'TRIGGER ' : ''}${i.reload ? 'RELOAD ' : ''}${i.start ? 'START' : ''}`,
        10,
        HEIGHT - 28 + (slot - 1) * 16,
      );
    }

    // Shot flashes: expanding rings in the shooter's colour, a "game world" effect.
    for (let n = this.flashes.length - 1; n >= 0; n--) {
      const f = this.flashes[n]!;
      const age = now - f.at;
      if (age > SHOT_FLASH_MS) {
        this.flashes.splice(n, 1);
        continue;
      }
      const k = age / SHOT_FLASH_MS;
      ctx.save();
      ctx.globalAlpha = 1 - k;
      ctx.strokeStyle = SLOT_COLORS[f.slot];
      ctx.fillStyle = '#ffffff';
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.arc(f.x, f.y, 8 + k * 46, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(f.x, f.y, 10 * (1 - k), 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    // Reload / start tags near each slot's aim.
    for (const slot of [1, 2] as const) {
      const i = this.inputs[slot];
      const x = (i.aimX / AIM_MAX) * WIDTH;
      const y = (i.aimY / AIM_MAX) * HEIGHT;
      ctx.font = 'bold 16px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillStyle = SLOT_COLORS[slot];
      if (now - this.startAt[slot] < TAG_MS) ctx.fillText(`P${slot} START`, x, y + 44);
    }

    // Crosshairs: from the overlay hook if installed, otherwise built in.
    if (this.painter !== null) {
      this.painter(ctx, WIDTH, HEIGHT);
    } else {
      for (const slot of [1, 2] as const) {
        const i = this.inputs[slot];
        drawCrosshair(ctx, {
          x: (i.aimX / AIM_MAX) * WIDTH,
          y: (i.aimY / AIM_MAX) * HEIGHT,
          color: SLOT_COLORS[slot],
          size: 14,
          trigger: i.trigger,
          reload: i.reload,
          label: `P${slot}`,
        });
      }
    }
  }
}
