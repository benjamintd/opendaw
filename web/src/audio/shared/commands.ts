/**
 * CommandParamSAB (ADR 0003 §2.2.3): SPSC ring of 32-byte commands.
 *
 * Words: `[0]` opcode, `[1..=4]` 16-byte EntityId (or up to four i32 arguments),
 * `[5]` param_id / flags, `[6]` f32 or i32 value, `[7]` override graph_seq / capture session.
 */
import type { AudioCommand, InputChannelMode, PreviewTarget } from "../../contracts/types.ts";
import { uuidToWords } from "./ids.ts";
import {
  COMMAND_CAPACITY,
  COMMAND_HEADER_WORDS,
  COMMAND_MASK,
  COMMAND_WORDS,
  Cmd,
} from "./layout.ts";

export const Op = {
  Play: 1,
  Stop: 2,
  Seek: 3,
  SetLoop: 4,
  SetMetronome: 5,
  ArmTrack: 6,
  StartRecord: 7,
  StopRecord: 8,
  RunLoopbackChirp: 9,
  SetParam: 10,
  ClearParam: 11,
  LiveNote: 12,
  ReleaseLiveNotes: 13,
  StartNoteRecord: 14,
  SetAnalysisTap: 15,
} as const;

/** `kind` argument of `daw_set_param` / `daw_clear_param`. */
export const ParamKind = { TrackGain: 0, TrackPan: 1, RouteGain: 2, PluginParam: 3, ClipGain: 4 } as const;

export const InputMode = { MonoCh0: 0, MonoCh1: 1, Stereo: 2 } as const;
const INPUT_MODES: Record<InputChannelMode, number> = {
  mono_ch0: InputMode.MonoCh0,
  mono_ch1: InputMode.MonoCh1,
  stereo: InputMode.Stereo,
};

/** `ArmTrack` flags in word 5. The parameter kind of `SetParam`/`ClearParam` is in the opcode's upper bits. */
export const ArmFlag = { HasTrack: 1, Monitor: 2, LowLatency: 4 } as const;
/** `SetAnalysisTap` flags in word 5. */
export const TapFlag = { HasPlugin: 1, CapturePre: 2 } as const;
export const PARAM_KIND_SHIFT = 8;

export interface EncodeContext {
  /**
   * Parameter overrides are cleared by the first graph with `write_seq >= overrideSeq`. The
   * main thread passes the sequence the *next* graph will get, so a graph that was already in
   * flight when the user moved the fader does not wipe the override.
   */
  overrideSeq: number;
  /** Capture session for `start_record` and `run_loopback_chirp`. */
  sessionId: number;
}

const f32 = new Float32Array(1);
const f32Bits = new Int32Array(f32.buffer);
function floatBits(value: number): number {
  f32[0] = value;
  return f32Bits[0];
}

export function encodeCommand(cmd: AudioCommand, ctx: EncodeContext): Int32Array {
  const w = new Int32Array(COMMAND_WORDS);
  const param = (op: number, kind: number, id: string, paramId: number, value: number) => {
    w[0] = op | (kind << PARAM_KIND_SHIFT);
    w.set(uuidToWords(id), 1);
    w[5] = paramId;
    w[6] = floatBits(value);
    w[7] = ctx.overrideSeq;
  };
  switch (cmd.kind) {
    case "play":
      w[0] = Op.Play;
      break;
    case "stop":
      w[0] = Op.Stop;
      break;
    case "seek":
      w[0] = Op.Seek;
      w[1] = Math.round(cmd.sample);
      break;
    case "set_loop":
      w[0] = Op.SetLoop;
      w[1] = Math.round(cmd.startSample);
      w[2] = Math.round(cmd.endSample);
      w[5] = cmd.enabled ? 1 : 0;
      break;
    case "set_metronome":
      w[0] = Op.SetMetronome;
      w[5] = cmd.enabled ? 1 : 0;
      w[6] = floatBits(cmd.gain);
      break;
    case "arm_track":
      w[0] = Op.ArmTrack;
      if (cmd.trackId !== null) w.set(uuidToWords(cmd.trackId), 1);
      w[5] =
        (cmd.trackId !== null ? ArmFlag.HasTrack : 0) |
        (cmd.monitorEnabled ? ArmFlag.Monitor : 0) |
        (cmd.lowLatencyMode ? ArmFlag.LowLatency : 0);
      w[6] = INPUT_MODES[cmd.inputMode];
      break;
    case "start_record":
      w[0] = Op.StartRecord;
      w[1] = Math.round(cmd.punchInSample);
      w[2] = Math.round(cmd.countInSamples);
      w[3] = Math.round(cmd.autoPunchOutSample);
      w[4] = Math.round(cmd.rtlSamples);
      w[7] = ctx.sessionId;
      break;
    case "start_note_record":
      w[0] = Op.StartNoteRecord;
      w[1] = Math.round(cmd.punchInSample);
      w[2] = Math.round(cmd.countInSamples);
      w[7] = ctx.sessionId;
      break;
    case "stop_record":
      w[0] = Op.StopRecord;
      break;
    case "live_note":
      w[0] = Op.LiveNote;
      w.set(uuidToWords(cmd.trackId), 1);
      w[5] = cmd.pitch;
      w[6] = cmd.velocity;
      break;
    case "release_live_notes":
      w[0] = Op.ReleaseLiveNotes;
      break;
    case "run_loopback_chirp":
      w[0] = Op.RunLoopbackChirp;
      w[7] = ctx.sessionId;
      break;
    case "set_track_gain":
      param(Op.SetParam, ParamKind.TrackGain, cmd.trackId, 0, cmd.gainDb);
      break;
    case "set_track_pan":
      param(Op.SetParam, ParamKind.TrackPan, cmd.trackId, 0, cmd.pan);
      break;
    case "set_route_gain":
      param(Op.SetParam, ParamKind.RouteGain, cmd.routeId, 0, cmd.gainDb);
      break;
    case "set_plugin_param":
      param(Op.SetParam, ParamKind.PluginParam, cmd.pluginId, cmd.paramId, cmd.value);
      break;
    case "set_clip_gain":
      param(Op.SetParam, ParamKind.ClipGain, cmd.clipId, 0, cmd.gainDb);
      break;
    case "clear_clip_gain_override":
      param(Op.ClearParam, ParamKind.ClipGain, cmd.clipId, 0, 0);
      break;
    case "clear_param_override":
      encodeClear(cmd.target, param);
      break;
    case "set_analysis_tap":
      w[0] = Op.SetAnalysisTap;
      if (cmd.pluginId !== null) w.set(uuidToWords(cmd.pluginId), 1);
      w[5] = (cmd.pluginId !== null ? TapFlag.HasPlugin : 0) | (cmd.capturePre ? TapFlag.CapturePre : 0);
      break;
  }
  return w;
}

function encodeClear(
  t: PreviewTarget,
  param: (op: number, kind: number, id: string, paramId: number, value: number) => void,
): void {
  switch (t.kind) {
    case "track_gain":
      return param(Op.ClearParam, ParamKind.TrackGain, t.trackId, 0, 0);
    case "track_pan":
      return param(Op.ClearParam, ParamKind.TrackPan, t.trackId, 0, 0);
    case "route_gain":
      return param(Op.ClearParam, ParamKind.RouteGain, t.routeId, 0, 0);
    case "plugin_param":
      return param(Op.ClearParam, ParamKind.PluginParam, t.pluginId, t.paramId, 0);
  }
}

/** Main-thread producer. Commands that don't fit wait in order; none is ever dropped. */
export class CommandProducer {
  private readonly ring: Int32Array;
  private readonly waiting: Int32Array[] = [];

  constructor(sab: SharedArrayBuffer) {
    this.ring = new Int32Array(sab);
  }

  push(words: Int32Array): void {
    this.flush();
    if (this.waiting.length > 0 || !this.tryPush(words)) this.enqueue(words);
  }

  /** Returns `true` once nothing is waiting. */
  flush(): boolean {
    let sent = 0;
    while (sent < this.waiting.length && this.tryPush(this.waiting[sent])) sent++;
    if (sent > 0) this.waiting.splice(0, sent);
    return this.waiting.length === 0;
  }

  /** Repeated writes to one parameter collapse, which bounds the queue during a long drag. */
  private enqueue(words: Int32Array): void {
    const last = this.waiting.at(-1);
    const isParam = (words[0] & 0xff) === Op.SetParam;
    if (last && isParam && [0, 1, 2, 3, 4, 5].every((i) => last[i] === words[i])) {
      last.set(words);
    } else {
      this.waiting.push(words);
    }
  }

  private tryPush(words: Int32Array): boolean {
    const write = this.ring[Cmd.WriteIdx];
    if (((write - Atomics.load(this.ring, Cmd.ReadIdx)) | 0) >= COMMAND_CAPACITY) return false;
    this.ring.set(words, COMMAND_HEADER_WORDS + (write & COMMAND_MASK) * COMMAND_WORDS);
    Atomics.store(this.ring, Cmd.WriteIdx, (write + 1) | 0);
    return true;
  }
}
