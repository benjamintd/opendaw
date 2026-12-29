// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { AudioCommand } from "../../contracts/types.ts";
import { Rig, seededRandom } from "../testing/rig.ts";
import { YIN_WINDOW, estimatePitchHz } from "./yin.ts";

const NOTES = { B0: 30.868, E1: 41.203, E2: 82.407, A2: 110, G3: 195.998, E4: 329.628, A4: 440, E6: 1318.51 };
const cents = (hz: number | null, want: number) => (hz === null ? Infinity : Math.abs(1_200 * Math.log2(hz / want)));
const signal = (f: (i: number) => number) => Float32Array.from({ length: YIN_WINDOW }, (_, i) => f(i));
const sine = (hz: number, rate: number, phase = 0, amp = 0.3) =>
  signal((i) => amp * Math.sin((2 * Math.PI * hz * i) / rate + phase));

describe("pitch estimation", () => {
  for (const rate of [44_100, 48_000]) {
    for (const [name, hz] of Object.entries(NOTES)) {
      it(`finds ${name} within 1 cent at ${rate} Hz, at any phase and detuning`, () => {
        for (let k = 0; k < 12; k++) {
          const target = hz * 2 ** ((k * 8 - 44) / 1_200);
          expect(cents(estimatePitchHz(sine(target, rate, k * 0.53), rate), target)).toBeLessThan(1);
        }
      });
    }
  }

  it("follows the fundamental of a string whose second harmonic is louder", () => {
    const rnd = seededRandom(3);
    for (const hz of [NOTES.B0, NOTES.E1, NOTES.E2, NOTES.G3]) {
      const w = (2 * Math.PI * hz) / 48_000;
      const string = signal((i) =>
        0.1 * Math.sin(w * i) + 0.2 * Math.sin(2 * w * i + 1) + 0.08 * Math.sin(3 * w * i + 2) + 0.002 * (rnd() - 0.5));
      expect(cents(estimatePitchHz(string, 48_000), hz)).toBeLessThan(1);
    }
  });

  it("ignores a DC offset under a note", () => {
    const x = sine(110, 48_000).map((v) => v + 0.4);
    expect(cents(estimatePitchHz(x, 48_000), 110)).toBeLessThan(1);
  });

  it("reports nothing for silence, DC, quiet hum, noise, rumble and broken input", () => {
    const rnd = seededRandom(7);
    const silent: Array<[string, Float32Array]> = [
      ["silence", signal(() => 0)],
      ["dc", signal(() => 0.5)],
      ["quiet", sine(110, 48_000, 0, 0.002)],
      ["noise", signal(() => rnd() - 0.5)],
      ["rumble", sine(12, 48_000)],
      ["nan", signal(() => NaN)],
    ];
    for (const [name, x] of silent) expect([name, estimatePitchHz(x, 48_000)]).toEqual([name, null]);
  });
});

describe("tuner", () => {
  const arm = (inputMode: "mono_ch0" | "mono_ch1"): AudioCommand => ({
    kind: "arm_track", trackId: "00000000-0000-7000-8000-000000000001", inputMode, monitorEnabled: false, lowLatencyMode: false,
  });
  function tone(rig: Rig, hz: number) {
    let n = 0;
    rig.input = () => {
      const ch1 = Float32Array.from({ length: 128 }, () => 0.3 * Math.sin((2 * Math.PI * hz * n++) / 48_000));
      return [new Float32Array(128), ch1];
    };
  }
  const pitches = (rig: Rig) => rig.posted.flatMap((m) => (m.type === "tuner-pitch" ? [m.hz] : []));

  it("hears the selected channel while stopped and unmonitored, and only while open", async () => {
    const rig = new Rig();
    rig.send(arm("mono_ch1"));
    tone(rig, 82.407);
    await rig.run(400);
    expect(pitches(rig)).toEqual([]);

    rig.io.handle({ type: "tuner", sampleRateHz: 48_000 });
    await rig.run(400);
    expect(pitches(rig).length).toBeGreaterThan(0);
    for (const hz of pitches(rig)) expect(cents(hz, 82.407)).toBeLessThan(1);
    expect(Math.max(...rig.outL.map(Math.abs))).toBe(0);

    rig.io.handle({ type: "tuner", sampleRateHz: null });
    const heard = pitches(rig).length;
    await rig.run(400);
    expect(pitches(rig).length).toBe(heard);
  });

  it("clears the reading when the input goes away, or the audio context stops", async () => {
    for (const stop of ["input", "context"] as const) {
      const rig = new Rig();
      rig.send(arm("mono_ch1"));
      tone(rig, 110);
      rig.io.handle({ type: "tuner", sampleRateHz: 48_000 });
      await rig.run(400);
      expect(pitches(rig).at(-1)).not.toBeNull();
      if (stop === "input") {
        rig.input = () => null;
        await rig.run(400);
      } else {
        for (let i = 0; i < 1_000; i++) rig.io.tick();
      }
      expect(pitches(rig).at(-1)).toBeNull();
    }
  });
});
