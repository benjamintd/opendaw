// Worst-case engine benchmark in WASM (ADR 0006 Pillar 3.2). Usage:
//   node crates/daw-integration-tests/perf_wasm.mjs <daw_worklet.wasm built with test-plugins> <graph file>
// The graph file comes from the `perf` example, or from the `voice_cost` test of daw-dsp:
//   VOICE_GRAPH_DIR=<dir> cargo test --release -p daw-dsp --test instrument_tests -- --ignored
//   node … <graph file> 100 1000   (warmup and measured quanta, as the notes end after 3 s)
//   node … <graph file of `perf … fx`> 2000 18000 1200   (and the target in us, PRD 0016)
// ABI: crates/daw-wasm/worklet/ABI.md.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const [wasmFile, graphFile, warmup, measured, target] = process.argv.slice(2);
assert(wasmFile && graphFile, "usage: perf_wasm.mjs <wasm> <graph> [warmup measured target]");

const Q = 128;
const WARMUP = Number(warmup ?? 2_000);
const MEASURED = Number(measured ?? 18_000);
const TARGET_US = Number(target ?? 1_000);
const RESIDENT_FRAMES = 96_000;
const id = (kind, n) => {
  const bytes = new Uint8Array(16);
  bytes[0] = kind;
  bytes[14] = n >> 8;
  bytes[15] = n & 255;
  return bytes;
};

const { instance } = await WebAssembly.instantiate(readFileSync(wasmFile), { env: { daw_read_pack: () => 0 } });
const wasm = instance.exports;
assert.equal(wasm.daw_init(1), 3);
const view = (Type, region, length) =>
  new Type(wasm.memory.buffer, wasm.daw_region_ptr(region), length);
const transport = view(Int32Array, 0, 16);
const output = view(Float32Array, 3, 2 * Q);
const voices = view(Float32Array, 4, 16 * 2 * Q);
const meta = view(Int32Array, 5, 16 * 8);
const metaBytes = view(Uint8Array, 5, 16 * 32);
const idRegion = view(Uint8Array, 6, 32);
const status = view(Int32Array, 8, 4);

const graph = readFileSync(graphFile);
view(Uint8Array, 1, graph.length).set(graph);
assert.equal(wasm.daw_decode_graph(graph.length, 1), 0, "graph decodes (needs test-plugins)");

let state = 0x9e3779b9;
const noise = Float32Array.from({ length: 65_536 }, () => {
  state ^= state << 13;
  state ^= state >>> 17;
  state ^= state << 5;
  return ((state >>> 0) / 2 ** 32 - 0.5) * 0.5;
});

// Assets 17..32 are the resident one-shots; 32 MB holds 16 stereo assets of 96,000 frames.
for (let n = 17; n <= 32; n += 1) {
  idRegion.fill(0);
  idRegion[31] = n;
  const ptr = wasm.daw_resident_alloc(2, RESIDENT_FRAMES);
  assert.notEqual(ptr, 0, "resident pool has room");
  const pcm = new Float32Array(wasm.memory.buffer, ptr, 2 * RESIDENT_FRAMES);
  for (let i = 0; i < pcm.length; i += 1) pcm[i] = noise[(i + n * 977) & 65_535];
  assert.equal(wasm.daw_resident_commit(), 0);
}

// Streaming clips are the first 16 created, one per track.
for (let slot = 0; slot < 16; slot += 1) {
  meta[slot * 8] = 1;
  metaBytes.set(id(5, slot), slot * 32 + 4);
  meta[slot * 8 + 5] = 0;
  meta[slot * 8 + 6] = Q;
}

wasm.daw_seek(0);
const times = new Float64Array(MEASURED);
let energy = 0;
for (let quantum = 0; quantum < WARMUP + MEASURED; quantum += 1) {
  transport[0] = quantum * Q;
  transport[1] = quantum * Q;
  transport[2] = 1;
  const start = performance.now();
  for (let slot = 0; slot < 16; slot += 1) {
    const from = (quantum * Q + slot * 977) % (noise.length - 2 * Q);
    for (let i = 0; i < 2 * Q; i += 1) voices[slot * 2 * Q + i] = noise[from + i];
  }
  wasm.daw_process();
  if (quantum >= WARMUP) times[quantum - WARMUP] = (performance.now() - start) * 1_000;
  energy += output[0] * output[0];
}
assert(energy > 0, "the benchmark must make sound");
assert.equal(status[0], 0, "nan_guard_faults");

times.sort();
const at = (p) => times[Math.floor(MEASURED * p)];
console.log(
  `wasm: p50 ${at(0.5).toFixed(1)} us, p95 ${at(0.95).toFixed(1)} us, p99 ${at(0.99).toFixed(1)} us per quantum (target ${TARGET_US} us)`,
);
assert(at(0.95) < TARGET_US, "p95 is over the target");
