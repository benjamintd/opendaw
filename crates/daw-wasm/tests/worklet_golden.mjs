// Runs the release daw-worklet WASM in a bare AudioWorklet-like realm and checks the golden
// SHA-256 hashes bit-exactly (ADR 0006 Pillar 3.3, ABI in ../worklet/ABI.md).
//
//   cargo build -p daw-worklet --target wasm32-unknown-unknown --release
//   node crates/daw-wasm/tests/worklet_golden.mjs

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const fixtureDir = path.join(repo, "fixtures/golden");
const targetDir = path.resolve(repo, process.env.CARGO_TARGET_DIR || "target");
const wasmIn = (dir) => path.join(dir, "wasm32-unknown-unknown/release/daw_worklet.wasm");

const MAX_MEMORY_BYTES = 100 * 1024 * 1024;
const EXPORTS = [
  "daw_clear_param", "daw_decode_graph", "daw_init", "daw_live_note", "daw_process", "daw_region_ptr",
  "daw_release_live_notes", "daw_resident_alloc", "daw_resident_commit", "daw_resident_evict", "daw_seek",
  "daw_set_analysis_tap", "daw_set_param",
];

function compile(file) {
  const module = new WebAssembly.Module(readFileSync(file));
  assert.deepEqual(WebAssembly.Module.imports(module), [{ module: "env", name: "daw_read_pack", kind: "function" }],
    `${file}: imports`);
  const functions = WebAssembly.Module.exports(module).filter((e) => e.kind === "function");
  assert.deepEqual(functions.map((e) => e.name).sort(), EXPORTS, `${file}: exports`);
  return module;
}

// The test-only plugin gets its own target directory so it can never replace the shipped build.
function buildTestPluginsWasm() {
  const dir = path.join(targetDir, "worklet-test-plugins");
  execFileSync(
    "cargo",
    ["build", "-p", "daw-worklet", "--release", "--target", "wasm32-unknown-unknown",
      "--features", "test-plugins", "--target-dir", dir],
    { cwd: repo, stdio: "inherit" },
  );
  return wasmIn(dir);
}

// Everything in this function runs inside the mock realm, serialised as source.
function workletRealm() {
  "use strict";
  const Q = 128;
  const TRANSPORT = 0, GRAPH = 1, INPUT = 2, OUTPUT = 3, VOICES = 4, VOICE_META = 5, ID = 6, PEAKS = 7, STATUS = 8;

  function boot(module, debugAssertFinite) {
    // The same made-up recordings as `synthetic_pack` in golden_hashes.rs.
    let memory = null;
    const daw_read_pack = (_pack, zone, start, frames, out) => {
      for (let i = 0; i < frames; i += 1) {
        for (let ch = 0; ch < 2; ch += 1) {
          memory[(out >> 1) + 2 * i + ch] = (((start + i) * (97 + zone) + ch * 13000) & 0x7fff) - 0x4000;
        }
      }
      return 1;
    };
    const { exports: wasm } = new WebAssembly.Instance(module, { env: { daw_read_pack } });
    if (wasm.daw_region_ptr(TRANSPORT) !== 0) throw new Error("region before init must be 0");
    if (wasm.daw_init(debugAssertFinite ? 1 : 0) !== 3) throw new Error("ABI version");
    const buffer = wasm.memory.buffer;
    memory = new Int16Array(buffer);
    const view = (Type, region, length) => {
      const ptr = wasm.daw_region_ptr(region);
      if (ptr <= 0) throw new Error("missing region " + region);
      return new Type(buffer, ptr, length);
    };
    return {
      wasm,
      buffer,
      transport: view(Int32Array, TRANSPORT, 16),
      transportF32: view(Float32Array, TRANSPORT, 16),
      graph: view(Uint8Array, GRAPH, 3145728),
      input: view(Float32Array, INPUT, 2 * Q),
      output: view(Float32Array, OUTPUT, 2 * Q),
      voices: view(Float32Array, VOICES, 16 * 2 * Q),
      voiceMeta: view(Int32Array, VOICE_META, 16 * 8),
      voiceMetaBytes: view(Uint8Array, VOICE_META, 16 * 32),
      id: view(Uint8Array, ID, 32),
      peaks: view(Int32Array, PEAKS, 128),
      status: view(Int32Array, STATUS, 4),
    };
  }

  function loadGraph(w, bytes, seq) {
    w.graph.set(bytes);
    return w.wasm.daw_decode_graph(bytes.length, seq);
  }

  function loadResident(w, asset) {
    w.id.set(asset.hash);
    const ptr = w.wasm.daw_resident_alloc(asset.channels, asset.frames);
    if (ptr === 0) throw new Error("resident pool full");
    // Copy bytes, not floats, so injected NaN payloads survive.
    new Uint8Array(w.buffer, ptr, asset.pcm.length).set(asset.pcm);
    if (w.wasm.daw_resident_commit() !== 0) throw new Error("commit");
  }

  const sameBytes = (a, b) => a.every((v, i) => v === b[i]);

  // Does what the JS shell does each quantum: fill one staging slot per overlapping clip.
  function stageVoices(w, fixture, start) {
    w.voiceMeta.fill(0);
    w.voices.fill(0);
    let slot = 0;
    for (const clip of fixture.clips) {
      if (clip.end <= start || clip.start >= start + Q) continue;
      const asset = fixture.assets.find((a) => sameBytes(a.hash, clip.assetHash));
      const from = Math.max(0, clip.start - start);
      const to = Math.min(Q, clip.end - start);
      for (let ch = 0; ch < 2; ch += 1) {
        const base = (asset.channels === 2 ? ch : 0) * asset.frames;
        for (let i = from; i < to; i += 1) {
          const pos = clip.assetOffset + start + i - clip.start;
          if (pos < asset.frames) w.voices[(slot * 2 + ch) * Q + i] = asset.samples[base + pos];
        }
      }
      w.voiceMeta[slot * 8] = 1;
      w.voiceMetaBytes.set(clip.id, slot * 32 + 4);
      w.voiceMeta[slot * 8 + 5] = from;
      w.voiceMeta[slot * 8 + 6] = to;
      slot += 1;
      if (slot > 16) throw new Error("too many voices for the staging path");
    }
  }

  function render(module, fixture, voicePath) {
    const w = boot(module, fixture.debugAssertFinite);
    // The samples of drum pads are always resident; no clip uses those.
    const onPad = (a) => !fixture.clips.some((c) => sameBytes(a.hash, c.assetHash));
    fixture.assets.filter((a) => voicePath === "resident" || onPad(a)).forEach((a) => loadResident(w, a));
    const code = loadGraph(w, fixture.graph, 1);
    if (code !== 0) throw new Error("daw_decode_graph returned " + code);
    w.wasm.daw_seek(fixture.start);

    const length = fixture.end - fixture.start;
    const pdc = w.status[2];
    const left = new Float32Array(length);
    const right = new Float32Array(length);
    let peak = 0;
    for (let done = 0; done < length + pdc; done += Q) {
      w.transport[0] = fixture.start + done;
      w.transport[1] = done;
      w.transport[2] = 1;
      if (voicePath === "staging") stageVoices(w, fixture, fixture.start + done);
      w.wasm.daw_process();
      for (let i = 0; i < Q; i += 1) {
        const at = done + i - pdc;
        if (at < 0 || at >= length) continue;
        left[at] = w.output[i];
        right[at] = w.output[Q + i];
      }
      for (const p of w.peaks) peak = Math.max(peak, p);
    }
    if (w.wasm.memory.buffer !== w.buffer) throw new Error("memory grew while rendering");
    return { left, right, pdc, faults: w.status[0], graphSeq: w.status[1], peak };
  }

  // Exercises every export for `quanta` quanta and reports whether memory ever moved.
  function soak(module, fixture, quanta) {
    const w = boot(module, true);
    const bytesAfterInit = w.buffer.byteLength;
    if (w.wasm.daw_init(1) !== 3) throw new Error("second init");
    w.input.fill(0.1);
    w.transportF32[7] = 0.7;
    loadGraph(w, fixture.graph, 1);
    w.wasm.daw_seek(-48000);
    let clicks = 0;
    for (let q = 0; q < quanta; q += 1) {
      w.transport[0] = q < 375 ? -48000 + q * Q : (q * Q) % 4096;
      w.transport[1] = q * Q;
      w.transport[2] = 1;
      w.transport[3] = q >= 375 ? 1 : 0;
      w.transport[5] = 4000;
      w.transport[6] = 1;
      if (q % 50 === 0) {
        if (loadGraph(w, fixture.graph, q + 2) !== 0) throw new Error("hot swap");
        fixture.assets.forEach((a) => loadResident(w, a));
      }
      if (q % 50 === 25) {
        fixture.assets.forEach((a) => {
          w.id.set(a.hash);
          if (w.wasm.daw_resident_evict() !== 0) throw new Error("evict");
        });
        w.wasm.daw_set_param(0, 0, -6, q + 2);
        w.wasm.daw_clear_param(0, 0);
      }
      w.wasm.daw_process();
      if (q < 375 && w.output.some((s) => s !== 0)) clicks += 1;
      if (!w.output.every((s) => Math.abs(s) <= 2)) throw new Error("output out of range");
      if (w.wasm.memory.buffer !== w.buffer || w.buffer.byteLength !== bytesAfterInit) {
        throw new Error("memory changed at quantum " + q);
      }
    }
    return { bytes: bytesAfterInit, clicks, faults: w.status[0] };
  }

  function decodeOnly(module, graph) {
    return loadGraph(boot(module, true), graph, 1);
  }

  return { render, soak, decodeOnly };
}

function createRealm() {
  const context = vm.createContext(Object.create(null));
  // AudioWorkletGlobalScope lacks these; BigInt is banned by ADR 0003 §2.2. Any touch throws.
  vm.runInContext(
    `for (const name of ["TextDecoder", "TextEncoder", "fetch", "URL", "performance", "BigInt",
                         "BigInt64Array", "BigUint64Array"]) {
       Object.defineProperty(globalThis, name, {
         configurable: false,
         get() { throw new Error("worklet realm touched " + name); },
       });
     }`,
    context,
  );
  assert.throws(() => vm.runInContext("BigInt(1)", context), /touched BigInt/);
  return vm.runInContext(`(${workletRealm})()`, context);
}

// Minimal reader for the clip table of a `daw_graph` binary (fixed-size little-endian records).
function readClips(graph) {
  const view = new DataView(graph.buffer, graph.byteOffset, graph.byteLength);
  const u64 = (at) => view.getUint32(at, true) + view.getUint32(at + 4, true) * 2 ** 32;
  const [tracks, pdcSlots, clips] = [16, 20, 24].map((at) => view.getUint32(at, true));
  const first = 60 + tracks * 68 + pdcSlots * 21;
  return Array.from({ length: clips }, (_, i) => {
    const at = first + i * 91;
    return {
      id: graph.slice(at, at + 16),
      assetHash: graph.slice(at + 16, at + 48),
      start: u64(at + 48),
      end: u64(at + 56),
      assetOffset: u64(at + 64),
    };
  });
}

function loadFixture(entry) {
  const read = (file) => new Uint8Array(readFileSync(path.join(fixtureDir, file)));
  const graph = read(entry.compiled_graph_file);
  return {
    graph,
    clips: readClips(graph),
    start: entry.start_sample,
    end: entry.end_sample,
    debugAssertFinite: entry.debug_assert_finite,
    assets: entry.assets.map((a) => {
      const pcm = read(a.file);
      assert.equal(pcm.length, a.channels * a.total_samples * 4, a.file);
      return {
        hash: new Uint8Array(Buffer.from(a.hash, "hex")),
        channels: a.channels,
        frames: a.total_samples,
        pcm,
        samples: new Float32Array(pcm.buffer, pcm.byteOffset, pcm.length / 4),
      };
    }),
  };
}

function canonicalSha256(left, right) {
  const hash = createHash("sha256");
  for (const channel of [left, right]) {
    const bytes = Buffer.alloc(channel.length * 4);
    channel.forEach((s, i) => bytes.writeFloatLE(s === 0 ? 0 : s, i * 4));
    hash.update(bytes);
  }
  return hash.digest("hex");
}

const shipped = compile(wasmIn(targetDir));
const testPlugins = compile(buildTestPluginsWasm());
const realm = createRealm();
const manifest = JSON.parse(readFileSync(path.join(fixtureDir, "manifest_v1.json"), "utf8"));
assert.equal(manifest.version, 1);
assert.equal(manifest.fixtures.length, 13);

for (const entry of manifest.fixtures) {
  const fixture = loadFixture(entry);
  const module = entry.requires_test_plugins ? testPlugins : shipped;
  if (entry.requires_test_plugins) {
    assert.ok(realm.decodeOnly(shipped, fixture.graph) < 0, "shipped build has the test plugin");
  }
  for (const voicePath of ["staging", "resident"]) {
    const name = `${entry.name} (${voicePath})`;
    const out = realm.render(module, fixture, voicePath);
    assert.equal(out.pdc, entry.pdc_master_latency, `${name}: PDC latency`);
    assert.equal(out.faults, entry.expected_nan_guard_faults, `${name}: nan_guard_faults`);
    assert.equal(out.graphSeq, 1, `${name}: graph seq`);
    assert.ok(out.peak > 0, `${name}: peaks`);
    assert.equal(canonicalSha256(out.left, out.right), entry.sha256, `${name}: SHA-256`);
    console.log(`ok  ${name}  ${entry.sha256.slice(0, 16)}`);
  }
}

const strip = manifest.fixtures.find((f) => f.name === "full_channel_strip");
const soak = realm.soak(shipped, loadFixture(strip), 3000);
assert.ok(soak.bytes <= MAX_MEMORY_BYTES, `memory ${soak.bytes} exceeds 100 MiB`);
assert.ok(soak.clicks > 0, "count-in metronome is audible at negative transport samples");
assert.equal(soak.faults, 0);
console.log(`ok  3000 quanta, constant ${(soak.bytes / 2 ** 20).toFixed(2)} MiB linear memory`);
