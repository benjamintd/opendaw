/** IO worker side of the tuner: estimates the pitch of the newest audio in the tuner ring. */
import { Tun } from "../shared/layout.ts";
import { tunerRead } from "../shared/tunerRing.ts";
import { YIN_WINDOW, estimatePitchHz } from "./yin.ts";

export const TUNER_POLL_MS = 15;
/** No new audio for this long means that the context stopped, not that a quantum is late. */
const STALLED_MS = 200;

export class Tuner {
  private readonly ring: Int32Array;
  private readonly samples: Float32Array;
  private readonly onPitch: (hz: number | null) => void;
  private readonly window = new Float32Array(YIN_WINDOW);
  private sampleRateHz = 0;
  /** Everything before this position is from the last time the tuner was open. */
  private startPos = 0;
  private filled = false;
  private lastPos = 0;
  private lastAudioMs = 0;
  private lastPollMs = -Infinity;
  private lastHz: number | null = null;

  constructor(sab: SharedArrayBuffer, onPitch: (hz: number | null) => void) {
    this.ring = new Int32Array(sab);
    this.samples = new Float32Array(sab);
    this.onPitch = onPitch;
  }

  get enabled(): boolean {
    return this.sampleRateHz > 0;
  }

  /** `null` turns it off. */
  set(sampleRateHz: number | null): void {
    this.sampleRateHz = sampleRateHz ?? 0;
    this.startPos = this.lastPos = Atomics.load(this.ring, Tun.WritePos);
    this.filled = false;
    this.lastHz = null;
    Atomics.store(this.ring, Tun.Enabled, sampleRateHz === null ? 0 : 1);
  }

  tick(nowMs: number): void {
    if (!this.enabled || nowMs - this.lastPollMs < TUNER_POLL_MS) return;
    this.lastPollMs = nowMs;
    const pos = Atomics.load(this.ring, Tun.WritePos);
    if (pos === this.lastPos) {
      if (nowMs - this.lastAudioMs >= STALLED_MS) this.report(null);
      return;
    }
    this.lastPos = pos;
    this.lastAudioMs = nowMs;
    this.filled ||= ((pos - this.startPos) | 0) >= YIN_WINDOW;
    if (!this.filled) return;
    tunerRead(this.samples, pos, this.window);
    this.report(estimatePitchHz(this.window, this.sampleRateHz));
  }

  private report(hz: number | null): void {
    if (hz === this.lastHz) return;
    this.lastHz = hz;
    this.onPitch(hz);
  }
}
