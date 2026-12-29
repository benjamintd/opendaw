// @vitest-environment node
/**
 * The browser's WASM against `crates/daw-wasm/client/tests/quantize_tests.rs`, which wrote the
 * golden file with the code that the CLI runs.
 */
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import type { AudioQuantizePlan, AudioQuantizeRequest, DeltaDto } from "../contracts";
import { OnsetAnalyzer } from "../wasm/daw_client/daw_client.js";
import { createDemoSongState } from "./demoSong";
import { MockCrdtEngine } from "./mockCrdtEngine";
import { WasmCrdtEngine } from "./wasmCrdtEngine";

const read = (path: string) => readFileSync(new URL(path, import.meta.url));
const golden = JSON.parse(read("../../../fixtures/golden/audio_quantize_v1.json").toString()) as {
  frames: number;
  first_audible_sample: number;
  delta: DeltaDto;
  onsets: { threshold_pct: number; offsets: number[] }[];
  plans: { request: AudioQuantizeRequest; plan: AudioQuantizePlan }[];
};

/** The same formula as in the Rust test. */
function signal(seed: number): Float32Array {
  let state = seed;
  const random = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>>= 0);
  };
  const f = Math.fround;
  let level = 0;
  return Float32Array.from({ length: golden.frames }, () => {
    if (random() % 9_000 === 0) level = f(f(0.2) + f((random() % 600) / 1_000));
    level = f(level * f(0.9993));
    const noise = f(f((random() % 65_536) / 32_768) - 1);
    return f(noise * f(level + f(0.004)));
  });
}

describe("audio quantize in WASM", () => {
  let engine: WasmCrdtEngine;
  beforeAll(async () => {
    engine = await WasmCrdtEngine.load(read("../wasm/daw_client/daw_client_bg.wasm"));
  });

  it("finds the same onsets as native code, at every threshold", () => {
    const [left, right] = [signal(1), signal(2)];
    const analyzer = new OnsetAnalyzer();
    // Other pieces than in the Rust test.
    for (let at = 0; at < golden.frames; at += 50_021) {
      analyzer.push(left.subarray(at, at + 50_021), right.subarray(at, at + 50_021));
    }
    analyzer.finish();
    expect(analyzer.firstAudibleSample()).toBe(golden.first_audible_sample);
    for (const { threshold_pct, offsets } of golden.onsets) {
      expect([...analyzer.onsets(threshold_pct / 100)], `${threshold_pct}%`).toEqual(offsets);
    }
  });

  it("plans the same slices as native code, and so does the mock", () => {
    engine.mergeDelta(golden.delta);
    const mock = new MockCrdtEngine({ ...createDemoSongState(), tempo_events: engine.getSongState().tempo_events });
    mock.mergeDelta(golden.delta);
    for (const { request, plan } of golden.plans) {
      expect(engine.planAudioQuantize(request)).toEqual(plan);
      expect(mock.planAudioQuantize(request)).toEqual(plan);
    }
    const [{ request }] = golden.plans;
    const none = { ...request, onset_offsets_samples: [] };
    const many = {
      ...request,
      onset_offsets_samples: Array.from({ length: 86 }, (_, n) => n * 3_000),
      first_audible_sample: null,
      grid_ticks: 60,
      strength_bp: 0,
    };
    for (const e of [engine, mock]) {
      expect(e.planAudioQuantize(none)).toEqual({ status: "no_onsets" });
      expect(e.planAudioQuantize(many)).toEqual({ status: "too_many_slices", slice_count: 86 });
    }
  });
});
