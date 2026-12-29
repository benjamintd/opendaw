// @vitest-environment node
/** The shipped `daw_worklet.wasm` behind the real shell (skipped until it has been built). */
import { existsSync, readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { build } from "vite";
import { describe, expect, it } from "vitest";
import { createEngineSabs, Tel } from "../shared/layout.ts";
import type { DawWorkletExports } from "../worklet/abi.ts";
import type { WorkletInit, WorkletReady } from "../worklet/messages.ts";
import { encodeGraph, uuid, type TestClip } from "./graphEncoder.ts";
import { Rig, makeAsset } from "./rig.ts";

const wasmPath = new URL("../../../public/wasm/daw_worklet.wasm", import.meta.url).pathname;
const present = existsSync(wasmPath);
const compile = () => new WebAssembly.Module(readFileSync(wasmPath));
const TRACKS = [{ id: uuid(1) }, { id: uuid(9) }];
const wave = (i: number, c: number) => Math.sin(i * 0.01 + c) * 0.25;

describe.skipIf(!present)("real daw-worklet module", () => {
  const long = makeAsset(250_000, 2, wave);
  const short = makeAsset(20_000, 2, wave);
  const clipOf = (n: number, a: typeof long, start: number, length: number, offset = 0): TestClip => ({
    id: uuid(100 + n), track: 0, asset: a.dto.hash, channels: 2, start, end: start + length, offset,
  });
  const boot = () => {
    const wasm = new WebAssembly.Instance(compile(), { env: { daw_read_pack: () => 0 } }).exports as unknown as DawWorkletExports;
    return { rig: new Rig({ wasm }), wasm };
  };

  it("plays streamed and resident clips bit-exactly across loop wraps in constant memory", async () => {
    const { rig, wasm } = boot();
    const bytes = wasm.memory.buffer.byteLength;
    await rig.addAssets([long, short]);
    // One clip at a time, on Master: audio tracks have a -3 dB centre pan, Master is unity.
    const clips = [clipOf(1, long, 0, 60_000, 95_000), clipOf(2, short, 60_000, 20_000)];
    rig.setGraph(encodeGraph([{ id: uuid(9) }], clips));
    rig.send({ kind: "set_loop", enabled: true, startSample: 1_003, endSample: 70_001 });
    await rig.run(8, 1);
    rig.clearOutput();
    rig.send({ kind: "play" });
    await rig.run(1_500);
    let t = 0;
    let wrong = 0;
    // The engine ramps the first quantum after a seek (128-sample de-click), so compare from there.
    for (let i = 0; i < rig.outL.length; i++) {
      const [plane, pos] = t < 60_000 ? [long.planes, 95_000 + t] : [short.planes, t - 60_000];
      const same = rig.outL[i] === plane[0][pos] && rig.outR[i] === plane[1][pos];
      if (!same && i >= 128) wrong++;
      if (++t === 70_001) t = 1_003;
    }
    expect(wrong).toBe(0);
    expect(rig.outL.length).toBeGreaterThan(140_000); // at least two passes
    expect([rig.telemetry("NanGuardFaults"), rig.telemetry("XrunCount"), rig.telemetry("GraphError")]).toEqual([0, 0, 0]);
    expect(rig.tel[Tel.TrackPeaks]).toBeGreaterThan(200_000);
    expect(wasm.memory.buffer.byteLength).toBe(bytes);
    expect(bytes).toBeLessThanOrEqual(100 * 1024 ** 2);
  });

  it("applies live overrides and clears them with the committing graph", async () => {
    const { rig } = boot();
    await rig.addAssets([long]);
    rig.setGraph(encodeGraph(TRACKS, [clipOf(1, long, 0, 250_000)]));
    await rig.run(8, 1);
    rig.send({ kind: "play" });
    const gain = () => rig.outL.at(-1)! / long.planes[0][rig.telemetry("TransportSample") - 1] / Math.SQRT1_2;
    await rig.run(20);
    expect(gain()).toBeCloseTo(1, 5);
    rig.send({ kind: "set_track_gain", trackId: uuid(1), gainDb: -20 });
    await rig.run(20);
    expect(gain()).toBeCloseTo(0.1, 3);
    rig.setGraph(encodeGraph(TRACKS, [clipOf(1, long, 0, 250_000)]));
    await rig.run(20);
    expect(gain()).toBeCloseTo(1, 3);
  });

  it("boots the bundled processor in a bare AudioWorkletGlobalScope", async () => {
    const output = await build({
      configFile: false,
      logLevel: "silent",
      build: {
        write: false,
        lib: { entry: new URL("../worklet/processor.ts", import.meta.url).pathname, formats: ["iife"], name: "p" },
      },
    });
    const { output: files } = (Array.isArray(output) ? output[0] : output) as { output: { code: string }[] };

    // Only what the ADR allows: no TextDecoder, fetch, URL or performance, and BigInt traps.
    let Processor: (new () => { port: FakePort; process(i: unknown, o: unknown): boolean }) | null = null;
    class FakePort {
      onmessage: ((e: { data: WorkletInit }) => void) | null = null;
      replies: WorkletReady[] = [];
      postMessage(m: WorkletReady) {
        this.replies.push(m);
      }
    }
    const scope = createContext({
      WebAssembly,
      SharedArrayBuffer,
      currentFrame: 0,
      AudioWorkletProcessor: class {
        port = new FakePort();
      },
      registerProcessor: (_: string, ctor: typeof Processor) => void (Processor = ctor),
    });
    runInContext("globalThis.BigInt = () => { throw new Error('BigInt used'); }; delete globalThis.performance;", scope);
    runInContext(files[0].code, scope);

    const p = new Processor!();
    const sabs = createEngineSabs();
    p.port.onmessage!({ data: { module: compile(), sabs, residentPort: {} as MessagePort } });
    expect(p.port.replies).toEqual([{ type: "ready", hasPerfTimer: false }]);
    const out = [[new Float32Array(128), new Float32Array(128)]];
    for (let i = 0; i < 100; i++) expect(p.process([[]], out)).toBe(true);
    const tel = new Int32Array(sabs.telemetry);
    expect([tel[Tel.WorkletRunning], tel[Tel.QuantumUsMax]]).toEqual([1, -1]);
  });
});
