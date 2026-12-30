/**
 * Mock `daw-worklet` implementing ABI.md: unity gain, no plugins, summed clips. Region reads
 * follow the documented voice lookup, so shell bugs show up as wrong samples.
 */
import { readGraph, type GraphClip } from "../shared/graphReader.ts";
import { bytesToHex, bytesToUuid } from "../shared/ids.ts";
import { ANALYSIS_TAP_HEADER_WORDS, Region, Tr, type DawWorkletExports } from "../worklet/abi.ts";

const Q = 128;
const GRAPH_BYTES = 3_145_728;
const REGION_BYTES = [64, GRAPH_BYTES, Q * 8, Q * 8, 16 * Q * 8, 16 * 32, 32, 512, 16, ANALYSIS_TAP_HEADER_WORDS * 4 + 4 * Q * 4];
const RESIDENT_BYTES = 8 * 1024 ** 2;

interface Resident {
  ptr: number;
  channels: number;
  frames: number;
  committed: boolean;
}

export class MockWasm implements DawWorkletExports {
  readonly memory: { readonly buffer: ArrayBuffer };
  readonly seeks: number[] = [];
  readonly params = new Map<string, { value: number; seq: number }>();
  readonly liveNotes: Array<[trackId: string, pitch: number, velocity: number] | "release"> = [];
  readonly residents = new Map<string, Resident>();
  analysisTap: { pluginId: string | null; capturePre: boolean } = { pluginId: null, capturePre: false };
  clips: GraphClip[] = [];
  graphSeq = 0;
  graphDecodes = 0;
  residentCapacity = RESIDENT_BYTES;
  private readonly at: number[] = [];
  private readonly i32: Int32Array;
  private readonly f32: Float32Array;
  private readonly u8: Uint8Array;
  private residentTop: number;

  constructor() {
    let top = 64;
    for (const bytes of REGION_BYTES) {
      this.at.push(top);
      top += bytes;
    }
    this.residentTop = top;
    this.memory = { buffer: new ArrayBuffer(top + RESIDENT_BYTES) };
    this.i32 = new Int32Array(this.memory.buffer);
    this.f32 = new Float32Array(this.memory.buffer);
    this.u8 = new Uint8Array(this.memory.buffer);
  }

  private id(bytes: number): Uint8Array {
    return this.u8.slice(this.at[Region.Id], this.at[Region.Id] + bytes);
  }
  private word(region: number, i: number): number {
    return this.i32[(this.at[region] >> 2) + i];
  }

  // Arrow properties: real WASM exports have no `this` either.
  daw_init = () => 3;
  daw_region_ptr = (region: number) => this.at[region] ?? 0;
  daw_seek = (sample: number) => void this.seeks.push(sample);
  daw_decode_graph = (len: number, seq: number) => {
    this.graphDecodes++;
    try {
      this.clips = readGraph(this.u8.slice(this.at[Region.Graph], this.at[Region.Graph] + len)).clips;
    } catch {
      return -2;
    }
    this.graphSeq = seq;
    for (const [key, p] of this.params) if (p.seq <= seq) this.params.delete(key);
    return 0;
  };
  daw_set_param = (kind: number, paramId: number, value: number, seq: number) =>
    void this.params.set(`${kind}:${bytesToUuid(this.id(16))}:${paramId}`, { value, seq });
  daw_clear_param = (kind: number, paramId: number) =>
    void this.params.delete(`${kind}:${bytesToUuid(this.id(16))}:${paramId}`);
  daw_live_note = (pitch: number, velocity: number) =>
    void this.liveNotes.push([bytesToUuid(this.id(16)), pitch, velocity]);
  daw_release_live_notes = () => void this.liveNotes.push("release");
  daw_set_analysis_tap = (enabled: number, capturePre: number) => {
    this.analysisTap = {
      pluginId: enabled !== 0 ? bytesToUuid(this.id(16)) : null,
      capturePre: enabled !== 0 && capturePre !== 0,
    };
    const tap = this.at[Region.AnalysisTap] >> 2;
    this.i32[tap] = 0;
    this.i32[tap + 1] = 0;
  };
  daw_resident_alloc = (channels: number, frames: number) => {
    const bytes = channels * frames * 4;
    if (bytes > this.residentCapacity) return 0;
    const ptr = this.residentTop;
    this.residentTop += bytes;
    this.residentCapacity -= bytes;
    this.residents.set(bytesToHex(this.id(32)), { ptr, channels, frames, committed: false });
    return ptr;
  };
  daw_resident_commit = () => {
    const r = this.residents.get(bytesToHex(this.id(32)));
    if (!r) return -1;
    r.committed = true;
    return 0;
  };
  daw_resident_evict = () => (this.residents.delete(bytesToHex(this.id(32))) ? 0 : -1);

  daw_process = () => {
    const out = this.at[Region.Output] >> 2;
    this.f32.fill(0, out, out + 2 * Q);
    let peak = 0;
    if (this.word(Region.Transport, Tr.IsPlaying) !== 0) {
      let t = this.word(Region.Transport, Tr.TransportSample);
      const loop = this.word(Region.Transport, Tr.LoopEnabled) !== 0;
      const loopEnd = this.word(Region.Transport, Tr.LoopEnd);
      for (let i = 0; i < Q; i++, t++) {
        if (loop && t === loopEnd && i > 0) t = this.word(Region.Transport, Tr.LoopStart);
        for (const clip of this.clips) {
          if (t < clip.startSample || t >= clip.endSample) continue;
          for (let c = 0; c < 2; c++) this.f32[out + c * Q + i] += this.sample(clip, t, i, c);
        }
        peak = Math.max(peak, Math.abs(this.f32[out + i]));
      }
    }
    if (this.word(Region.Transport, Tr.InputMonitoring) !== 0) {
      const input = this.at[Region.Input] >> 2;
      for (let i = 0; i < 2 * Q; i++) this.f32[out + i] += this.f32[input + i];
    }
    this.i32[this.at[Region.Peaks] >> 2] = (Math.min(2147, peak) * 1e6) | 0;
    this.i32[(this.at[Region.Status] >> 2) + 1] = this.graphSeq;
    const tap = this.at[Region.AnalysisTap] >> 2;
    if (this.analysisTap.pluginId !== null) {
      const samples = tap + ANALYSIS_TAP_HEADER_WORDS;
      this.i32[tap] = 1;
      this.i32[tap + 1] = this.analysisTap.capturePre ? 1 : 0;
      if (this.analysisTap.capturePre) {
        for (let i = 0; i < 2 * Q; i++) this.f32[samples + i] = this.f32[out + i];
      }
      for (let i = 0; i < 2 * Q; i++) this.f32[samples + 2 * Q + i] = this.f32[out + i];
    } else {
      this.i32[tap] = 0;
      this.i32[tap + 1] = 0;
    }
  };

  private sample(clip: GraphClip, t: number, i: number, c: number): number {
    for (let s = 0; s < 16; s++) {
      const m = (this.at[Region.VoiceMeta] >> 2) + s * 8;
      if (this.i32[m] === 0 || i < this.i32[m + 5] || i >= this.i32[m + 6]) continue;
      if (![0, 1, 2, 3].every((k) => this.i32[m + 1 + k] === clip.clipIdWords[k])) continue;
      return this.f32[(this.at[Region.Voices] >> 2) + s * 2 * Q + c * Q + i];
    }
    const r = this.residents.get(clip.assetHash);
    const pos = clip.assetOffsetSamples + t - clip.startSample;
    if (!r?.committed || pos >= r.frames) return 0;
    return this.f32[(r.ptr >> 2) + (r.channels === 2 ? c * r.frames : 0) + pos];
  }
}
