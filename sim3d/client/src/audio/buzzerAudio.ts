import type { SimSnapshot } from '../types/sim.ts';

export interface BuzzerTone { active: boolean; hz: number; sourceIds: string[] }

export function selectBuzzerTone(snapshot: SimSnapshot | null, connected: boolean): BuzzerTone {
  const sourceIds: string[] = [];
  let hz = 0;
  if (connected && snapshot && !snapshot.paused) {
    for (const { deviceId, oracle } of snapshot.stations) {
      // A mute applies to this box, not to other boxes. A lost broker is not a local mute.
      if (oracle.buzzer !== true || oracle.muted || !Number.isFinite(oracle.hz) || oracle.hz <= 0) continue;
      sourceIds.push(deviceId);
      hz = Math.max(hz, oracle.hz);
    }
  }
  return { active: hz > 0, hz, sourceIds };
}

// No audio nodes, global listeners or browser globals are touched on import/construction.
export class BuzzerAudioEngine {
  private readonly createContext: () => AudioContext;
  private ctx: AudioContext | null = null;
  private osc: OscillatorNode | null = null;
  private gain: GainNode | null = null;
  private hz = 0;
  private percent = 25;
  private disposed = false;

  constructor(createContext: () => AudioContext = () => new AudioContext()) {
    this.createContext = createContext;
  }

  private readonly onPageHide = () => this.release();
  private readonly onState = () => this.sync();

  // Invoke from the click handler itself: do not await another operation first.
  async setEnabled(enabled: boolean): Promise<void> {
    if (!enabled) { this.release(); return; }
    if (this.disposed) throw new Error('Audio engine disposed');
    const ctx = this.ctx ?? this.createContext();
    if (!this.ctx) {
      this.ctx = ctx;
      ctx.addEventListener('statechange', this.onState);
      if (typeof window !== 'undefined') window.addEventListener('pagehide', this.onPageHide);
    }
    try {
      if (ctx.state !== 'running') await ctx.resume();
      // A late resume cannot reopen a muted/disposed or newer context.
      if (ctx === this.ctx) this.sync();
    } catch (error) {
      if (ctx !== this.ctx) return;
      this.release();
      throw error;
    }
  }

  setVolume(percent: number): void {
    this.percent = Number.isFinite(percent) ? Math.max(0, Math.min(percent, 100)) : 0;
    this.sync();
  }

  update(tone: BuzzerTone): void {
    this.hz = tone.active && Number.isFinite(tone.hz) && tone.hz > 0 ? tone.hz : 0;
    this.sync();
  }

  private sync(): void {
    const ctx = this.ctx;
    if (!ctx || ctx.state !== 'running' || !this.hz || !this.percent) { this.stopTone(); return; }
    if (!this.osc || !this.gain) {
      const gain = ctx.createGain();
      const osc = ctx.createOscillator();
      osc.type = 'square';
      osc.frequency.value = this.hz;
      gain.gain.value = 0.12 * (this.percent / 100);
      osc.connect(gain);
      gain.connect(ctx.destination);
      this.gain = gain;
      this.osc = osc;
      osc.start();
    } else {
      this.osc.frequency.value = this.hz;
      this.gain.gain.value = 0.12 * (this.percent / 100);
    }
  }

  private stopTone(): void {
    if (this.gain) { this.gain.gain.value = 0; this.gain.disconnect(); this.gain = null; }
    if (this.osc) { this.osc.stop(); this.osc.disconnect(); this.osc = null; }
  }

  private release(): void {
    const ctx = this.ctx;
    this.ctx = null;
    if (typeof window !== 'undefined') window.removeEventListener('pagehide', this.onPageHide);
    if (!ctx) return;
    ctx.removeEventListener('statechange', this.onState);
    this.stopTone();
    if (ctx.state !== 'closed') void ctx.close().catch(() => {});
  }

  dispose(): void {
    this.disposed = true;
    this.release();
  }
}
