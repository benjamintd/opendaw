/**
 * Client controller for the three state tiers of ADR 0007 §2.2: durable CRDT edits, 60 Hz
 * parameter overrides, and local session state. React reads `getSnapshot()`; anything that
 * changes at frame rate goes through the imperative subscriptions instead.
 */

import {
  CANONICAL_SAMPLE_RATE_HZ,
  ClipField,
  MAX_RTL_SAMPLES,
  MAX_SONG_SAMPLES,
  MAX_TEMPO_EVENTS,
  MAX_WRITES_PER_BATCH,
  NIL_ENTITY_ID,
  PPQ,
  PluginField,
  RENDER_QUANTUM_SAMPLES,
  RouteField,
  SongMetaField,
  TableId,
  TempoEventField,
  TrackField,
  previewTargetKey,
  type ActorId,
  type AgentTokenSummaryDto,
  type AssetHash,
  type AudioAssetDto,
  type AudioCommand,
  type AudioEnginePort,
  type CellValueDto,
  type CellWriteDto,
  type ChangeBatchDto,
  type ClipDto,
  type CompileDiagnosticDto,
  type ConnectionStatus,
  type CrdtEnginePort,
  type EntityId,
  type HistoryEntryDto,
  type InputChannelMode,
  type LivePeaksPacket,
  type PeerStateDto,
  type PresenceDto,
  type PreviewTarget,
  type RecordingFinalizedEvent,
  type Role,
  type SongStateDto,
  type SyncClientPort,
  type TelemetryView,
  type TimelinePosDto,
} from "../contracts";
import { LAYOUT, TRACK_PALETTE } from "../ui/tokens";
import { clipEndSample, clipStartSample, clipStartTick, notesByClip } from "./clips";
import { compareByRankAndId, generateUuidV7, rankAfter, truncateUtf8 } from "./id";
import { NoteEditor } from "./noteEditor";
import { ALL_MIDI_INPUTS, DEFAULT_KEYS_OCTAVE, NoteInput, type MidiInputInfo, type MidiStatus } from "./noteInput";
import { DRUMS_URI, SYNTH_URI, instrumentUri } from "./notes";
import { nextTakeName, takeGroups, type TakeGroup } from "./takes";
import { clampBpmMilli, clampTempoTick, tempoChangeAt, tempoChanges } from "./tempoChanges";
import { TempoMap } from "./tempoMap";
import { orderedTracks } from "./tracks";
import {
  cellWrite,
  newClipWrites,
  newMidiClipWrites,
  newPluginWrites,
  newRouteWrites,
  newTrackWrites,
  noteWrite,
} from "./writes";

export type SnapGrid = "off" | "1bar" | "1/4" | "1/8" | "1/16";
export type LaneHeightMode = "compact" | "default" | "expanded";
export type DockTab = "mixer" | "fx" | "notes";
/** What the `+` buttons add. An instrument is a MIDI track with its plugin. */
export type NewTrackKind = "audio" | "bus" | "synth" | "drums";
export type RightDrawerTab = "activity" | "audio";
export type ActivitySubTab = "history" | "tokens";

/**
 * What the capture hardware is doing. `finalizing` is the engine's TailDrain. Uploads are not
 * part of it: another take may be recorded while an earlier one is still being uploaded.
 */
export type RecordingPhase = "idle" | "recording" | "finalizing";

export interface Notice {
  level: "info" | "error";
  text: string;
}

export interface CalibrationStatus {
  ok: boolean;
  rtlSamples?: number;
  snrRatio?: number;
  reason?: string;
}

export interface DawUiSnapshot {
  version: number;
  booted: boolean;
  isolationBlocked: boolean;
  sampleRateHz: number;
  hasPerfTimer: boolean;
  connectionStatus: ConnectionStatus;
  role: Role;
  assignedActorId: ActorId | null;
  song: SongStateDto;
  trackSlotById: ReadonlyMap<EntityId, number>;
  diagnostics: CompileDiagnosticDto[];
  peers: PeerStateDto[];
  unhydratedAssets: ReadonlySet<AssetHash>;
  overrunClipIds: ReadonlySet<EntityId>;

  // Transport & local session state
  isPlaying: boolean;
  recordingPhase: RecordingPhase;
  punchInSample: number;
  /** Track that shows the live waveform, until the take's clip replaces it. */
  liveTakeTrackId: EntityId | null;
  countInBars: 0 | 1 | 2;
  loopEnabled: boolean;
  loopStartSample: number;
  loopEndSample: number;
  metronomeEnabled: boolean;
  metronomeGain: number;
  snapGrid: SnapGrid;

  // Selection & Overdubbing local state
  selectedTrackId: EntityId | null;
  selectedClipIds: ReadonlySet<EntityId>;
  armedTrackId: EntityId | null;
  inputMonitorEnabled: boolean;
  lowLatencyMode: boolean;
  inputChannelMode: InputChannelMode;
  autoMuteOverlappedClips: boolean;
  inputDeviceId: string;
  outputDeviceId: string;
  /** `null` while this device pair is uncalibrated. */
  rtlSamples: number | null;
  calibration: CalibrationStatus | null;
  isCalibrating: boolean;
  /** Wanted; it shows only in the Audio panel, while an audio track is armed. */
  tunerOpen: boolean;
  tunerA4Hz: number;
  lastTakeOverrun: boolean;
  notice: Notice | null;
  xrunCount: number;
  nanGuardFaults: number;

  // Instruments
  selectedNoteIds: ReadonlySet<EntityId>;
  quantizeStrengthPct: number;
  /** The computer keyboard plays notes, and its letters are no shortcuts. */
  keysEnabled: boolean;
  keysOctave: number;
  keysVelocity: number;
  midiStatus: MidiStatus;
  midiInputs: readonly MidiInputInfo[];
  midiInputId: string;
  /** 1 to 16, or 0 for all. */
  midiChannel: number;
  /** Recorded notes go into the clip that is already there. */
  overdub: boolean;

  // Layout state
  zoomPxPerBeat: number;
  laneHeightMode: LaneHeightMode;
  /** `null` shows the lane only if the tempo changes. */
  tempoLane: boolean | null;
  /** Tick of the change that sets the tempo at the playhead. */
  tempoTick: number;
  headerWidthPx: number;
  dockOpen: boolean;
  dockTab: DockTab;
  rightDrawerOpen: boolean;
  rightDrawerTab: RightDrawerTab;
  activitySubTab: ActivitySubTab;

  // History & Agent Tokens
  history: HistoryEntryDto[];
  agentTokens: AgentTokenSummaryDto[];
  lastMintedToken: { tokenId: EntityId; secretToken: string } | null;
}

/** `SyncClient` extras that the frozen port does not have. */
type ExtendedSync = SyncClientPort & {
  onDeltaSeq?: (cb: (toSeq: number) => void) => () => void;
  onFatalError?: (cb: (err: Error) => void) => () => void;
};

/** One clip's new placement, as produced by a timeline drag. */
export interface ClipMove {
  clipId: EntityId;
  start: TimelinePosDto;
  trackId: EntityId;
}

function clampA4(hz: number): number {
  return Number.isFinite(hz) ? Math.min(MAX_TUNER_A4_HZ, Math.max(MIN_TUNER_A4_HZ, Math.round(hz))) : DEFAULT_TUNER_A4_HZ;
}

export interface DawControllerOptions {
  audio: AudioEnginePort;
  crdt: CrdtEnginePort;
  sync: ExtendedSync;
  isCrossOriginIsolated?: () => boolean;
  historyDebounceMs?: number;
  storage?: Pick<Storage, "getItem" | "setItem"> | null;
  /** Defaults to the browser's; `null` where there is none. */
  requestMidi?: (() => Promise<MIDIAccess>) | null;
}

const RTL_STORAGE_PREFIX = "garageblood:rtl:";
const TUNER_A4_STORAGE_KEY = "garageblood:tuner-a4";
export const MIN_TUNER_A4_HZ = 432;
export const MAX_TUNER_A4_HZ = 448;
const DEFAULT_TUNER_A4_HZ = 440;
const DEFAULT_HISTORY_DEBOUNCE_MS = 250;
const PRESENCE_INTERVAL_MS = 500;
/** Commands take a few quanta to reach the worklet; only then can telemetry disagree with us. */
const TRANSPORT_SETTLE_MS = 300;
const CAPTURE_START_TIMEOUT_MS = 2_000;
const NOTICE_MS = 5_000;
const REMOTE_PREVIEW_MS = 2_000;
const UNCALIBRATED_RTL_SAMPLES = -1;
const MIN_LOOPBACK_SNR_RATIO = 5.0;
const SNR_TOO_LOW = "Loopback SNR too low — check input";
const MAX_COPY_WORDS = 8;
const MAX_NAME_BYTES = 64;
export const MAX_TIME_SIG_NUM = 32;
export const TIME_SIG_DENS: readonly number[] = [1, 2, 4, 8, 16, 32];

const SNAP_TICKS: Record<Exclude<SnapGrid, "off" | "1bar">, number> = {
  "1/4": PPQ,
  "1/8": PPQ / 2,
  "1/16": PPQ / 4,
};

/** Engine messages may be long; UI copy may not (ADR 0008 §2.1.4). */
function shortCopy(message: string, fallback: string): string {
  const words = message.trim().split(/\s+/);
  return message.trim() && words.length <= MAX_COPY_WORDS ? message.trim() : fallback;
}

function liveTempoEvents(song: SongStateDto, tick: number): EntityId[] {
  return Object.values(song.tempo_events)
    .filter((e) => !e.deleted && e.tick === tick)
    .map((e) => e.id);
}

export function ticksPerBeat(song: SongStateDto): number {
  return (PPQ * 4) / Math.max(1, song.meta.time_sig_den);
}

export function ticksPerBar(song: SongStateDto): number {
  return ticksPerBeat(song) * Math.max(1, song.meta.time_sig_num);
}

export class DawController {
  readonly audio: AudioEnginePort;
  readonly crdt: CrdtEnginePort;
  readonly sync: ExtendedSync;
  readonly noteInput: NoteInput;
  readonly noteEditor: NoteEditor;

  private readonly checkCrossOriginIsolated: () => boolean;
  private readonly historyDebounceMs: number;
  private readonly storage: Pick<Storage, "getItem" | "setItem"> | null;

  private state: DawUiSnapshot;
  private listeners = new Set<() => void>();
  private livePeaksListeners = new Set<(pkt: LivePeaksPacket) => void>();
  private previewTargetListeners = new Map<string, Set<(value: number) => void>>();
  private unsubscribers: Array<() => void> = [];

  /** Bumped by boot/dispose; an older boot that is still awaiting must not subscribe. */
  private bootEpoch = 0;
  private audioInit: ReturnType<AudioEnginePort["init"]> | null = null;
  private graphWriteSeq = 0;
  private syncedAssets: string | null = null;
  private activeDrags = new Map<string, { target: PreviewTarget; value: number | null }>();
  private lastHistorySeq = 0;
  private historyLoaded = false;
  private historyDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private noticeTimer: ReturnType<typeof setTimeout> | null = null;
  private peerPresence = new Map<ActorId, { presence: PresenceDto; receivedAtMs: number }>();
  private remotePreviewTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private lastPresenceSentMs = -Infinity;
  private transportSample = 0;
  private lastTransportCommandMs = -Infinity;
  /** The engine has confirmed the start of the current take. */
  private captureConfirmed = false;

  constructor(opts: DawControllerOptions) {
    this.audio = opts.audio;
    this.crdt = opts.crdt;
    this.sync = opts.sync;
    this.checkCrossOriginIsolated =
      opts.isCrossOriginIsolated ??
      (() => Boolean((globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated));
    this.historyDebounceMs = opts.historyDebounceMs ?? DEFAULT_HISTORY_DEBOUNCE_MS;
    this.storage =
      opts.storage !== undefined
        ? opts.storage
        : typeof globalThis.localStorage !== "undefined"
          ? globalThis.localStorage
          : null;
    const host = {
      crdt: this.crdt,
      getSnapshot: () => this.state,
      updateState: (partial: Partial<DawUiSnapshot>) => this.updateState(partial),
      notify: (level: Notice["level"], text: string) => this.notify(level, text),
    };
    this.noteEditor = new NoteEditor({
      ...host,
      commit: (label, writes) => this.commitChunked(label, writes),
      gridTicks: () => this.gridTicks(),
    });
    const requestMidi =
      opts.requestMidi === undefined ? globalThis.navigator?.requestMIDIAccess?.bind(navigator) : opts.requestMidi;
    this.noteInput = new NoteInput({
      ...host,
      sendCommand: (cmd) => this.audio.sendCommand(cmd),
      resumeAudio: () => void this.audio.resume().catch(() => undefined),
      heardTickAt: (timeMs) => Math.round(this.crdt.sampleToTick(Math.round(this.audio.heardSampleAt(timeMs)))),
      requestMidi: requestMidi ? () => requestMidi({ sysex: false }) : undefined,
    });

    const song = this.crdt.getSongState();
    this.state = {
      version: 0,
      booted: false,
      isolationBlocked: false,
      sampleRateHz: CANONICAL_SAMPLE_RATE_HZ,
      hasPerfTimer: true,
      connectionStatus: this.sync.getConnectionStatus(),
      role: this.sync.getRole(),
      assignedActorId: this.sync.getAssignedActorId(),
      song,
      trackSlotById: new Map<EntityId, number>(),
      diagnostics: [],
      peers: [],
      unhydratedAssets: new Set<AssetHash>(),
      overrunClipIds: new Set<EntityId>(),

      isPlaying: false,
      recordingPhase: "idle",
      punchInSample: 0,
      liveTakeTrackId: null,
      countInBars: 1,
      loopEnabled: false,
      loopStartSample: 0,
      loopEndSample: this.crdt.tickToSample(PPQ * 16), // 4 bars in 4/4
      metronomeEnabled: false,
      metronomeGain: 0.5,
      snapGrid: "1/16",

      selectedTrackId: orderedTracks(song)[0]?.id ?? null,
      selectedClipIds: new Set<EntityId>(),
      armedTrackId: null,
      inputMonitorEnabled: false,
      lowLatencyMode: false,
      inputChannelMode: "mono_ch0",
      autoMuteOverlappedClips: true,
      inputDeviceId: "default",
      outputDeviceId: "default",
      rtlSamples: this.loadRtlSamples("default", "default"),
      calibration: null,
      isCalibrating: false,
      lastTakeOverrun: false,
      notice: null,
      xrunCount: 0,
      nanGuardFaults: 0,

      selectedNoteIds: new Set<EntityId>(),
      quantizeStrengthPct: 100,
      keysEnabled: false,
      keysOctave: DEFAULT_KEYS_OCTAVE,
      keysVelocity: 100,
      midiStatus: "off",
      midiInputs: [],
      midiInputId: ALL_MIDI_INPUTS,
      midiChannel: 0,
      overdub: false,

      zoomPxPerBeat: 48,
      laneHeightMode: "default",
      tempoLane: null,
      tempoTick: 0,
      headerWidthPx: LAYOUT.headerWidthDefault,
      dockOpen: true,
      dockTab: "mixer",
      rightDrawerOpen: false,
      rightDrawerTab: "activity",
      tunerOpen: false,
      tunerA4Hz: this.loadTunerA4Hz(),
      activitySubTab: "history",

      history: [],
      agentTokens: [],
      lastMintedToken: null,
    };
  }

  getSnapshot(): DawUiSnapshot {
    return this.state;
  }

  subscribe(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  subscribeLivePeaks(cb: (pkt: LivePeaksPacket) => void): () => void {
    this.livePeaksListeners.add(cb);
    return () => {
      this.livePeaksListeners.delete(cb);
    };
  }

  /**
   * Registers an imperative DOM subscriber for a 60 Hz preview target so
   * incoming remote `LivePreview` frames animate sliders with zero React re-renders.
   */
  subscribePreviewTarget(target: PreviewTarget, cb: (value: number) => void): () => void {
    const key = previewTargetKey(target);
    let set = this.previewTargetListeners.get(key);
    if (!set) {
      set = new Set();
      this.previewTargetListeners.set(key, set);
    }
    set.add(cb);
    return () => {
      set?.delete(cb);
      if (set && set.size === 0) {
        this.previewTargetListeners.delete(key);
      }
    };
  }

  /** Latest presence per remote peer, read by the canvas without a React render. */
  getPeerPresence(): ReadonlyMap<ActorId, { presence: PresenceDto; receivedAtMs: number }> {
    return this.peerPresence;
  }

  /**
   * Resolves once audio is up; sync connects in the background, so a server outage never
   * blocks the UI. `audio.init()` is never reached without cross-origin isolation.
   */
  async boot(cfg: { songId: string; apiBaseUrl: string; token: string }): Promise<boolean> {
    this.dispose();
    const epoch = this.bootEpoch;
    if (!this.checkCrossOriginIsolated()) {
      this.updateState({ isolationBlocked: true, booted: false });
      return false;
    }

    let audioInfo: Awaited<ReturnType<AudioEnginePort["init"]>>;
    try {
      this.audioInit ??= this.audio.init({
        songId: cfg.songId,
        apiBaseUrl: cfg.apiBaseUrl,
        getAuthToken: () => cfg.token,
      });
      audioInfo = await this.audioInit;
    } catch {
      this.audioInit = null;
      if (epoch === this.bootEpoch) this.notify("error", "Audio engine failed — reload");
      return false;
    }
    if (epoch !== this.bootEpoch) return false;

    this.unsubscribers.push(
      this.audio.onAssetHydrationChange((unhydrated) => {
        this.updateState({ unhydratedAssets: new Set(unhydrated) });
      }),
      this.audio.onLiveRecordingPeaks((pkt) => {
        for (const cb of this.livePeaksListeners) cb(pkt);
      }),
      this.audio.onRecordingFinalized((ev) => {
        void this.handleRecordingFinalized(ev);
      }),
      this.sync.onStateChange(() => {
        this.recompileAndPushGraph();
      }),
      this.sync.onStatusChange(() => this.handleSyncStatus()),
      this.sync.onPresenceChange((peers) => this.handlePeers(peers)),
      this.sync.onLivePreview((peerId, preview) => {
        if (peerId !== this.sync.getAssignedActorId()) this.showRemotePreview(preview.target, preview.value);
      }),
    );
    if (this.sync.onDeltaSeq) {
      this.unsubscribers.push(
        this.sync.onDeltaSeq((toSeq) => {
          if (toSeq > this.lastHistorySeq) this.scheduleHistoryRefresh();
        }),
      );
    }
    if (this.sync.onFatalError) {
      this.unsubscribers.push(this.sync.onFatalError(() => this.notify("error", "Session rejected — sign in again")));
    }

    this.updateState({
      booted: true,
      isolationBlocked: false,
      sampleRateHz: audioInfo.sampleRateHz,
      hasPerfTimer: audioInfo.hasPerfTimer,
    });
    this.recompileAndPushGraph();
    // Rejections arrive through `onFatalError`; `disconnect()` rejects too, on purpose.
    this.sync.connect(cfg.songId, cfg.token).catch(() => undefined);
    this.handleSyncStatus();
    this.broadcastPresence();
    void this.reconnectMidi(epoch);
    return true;
  }

  /** Listens to MIDI devices again if the user allowed it before; never shows a prompt. */
  private async reconnectMidi(epoch: number): Promise<void> {
    try {
      const { state } = await navigator.permissions.query({ name: "midi" as PermissionName });
      if (state === "granted" && epoch === this.bootEpoch) await this.noteInput.connectMidi();
    } catch {
      // The browser does not know this permission: the user connects by hand.
    }
  }

  dispose(): void {
    this.bootEpoch += 1;
    if (this.historyDebounceTimer !== null) clearTimeout(this.historyDebounceTimer);
    this.historyDebounceTimer = null;
    if (this.noticeTimer !== null) clearTimeout(this.noticeTimer);
    this.noticeTimer = null;
    for (const timer of this.remotePreviewTimers.values()) clearTimeout(timer);
    this.remotePreviewTimers.clear();
    if (this.unsubscribers.length === 0) return;
    this.noteInput.releaseAll();
    this.noteInput.disconnectMidi();
    for (const unsub of this.unsubscribers) unsub();
    this.unsubscribers = [];
    this.sync.disconnect();
  }

  private handleSyncStatus(): void {
    const role = this.sync.getRole();
    const connectionStatus = this.sync.getConnectionStatus();
    this.updateState({ connectionStatus, role, assignedActorId: this.sync.getAssignedActorId() });
    if (connectionStatus === "synced" && !this.historyLoaded) {
      this.historyLoaded = true;
      void this.refreshHistory();
    }
  }

  private handlePeers(peers: PeerStateDto[]): void {
    const nowMs = performance.now();
    const next: typeof this.peerPresence = new Map();
    for (const { actor_id, presence } of peers) {
      if (!presence) continue;
      const known = this.peerPresence.get(actor_id);
      next.set(actor_id, known?.presence === presence ? known : { presence, receivedAtMs: nowMs });
    }
    this.peerPresence = next;
    // Playheads move at frame rate; React only needs to know who is here and who is armed.
    const summary = (list: readonly PeerStateDto[]) =>
      JSON.stringify(list.map((p) => [p.actor_id, p.display_name, p.role, p.presence?.armed_track_id, p.presence?.is_recording]));
    if (summary(peers) !== summary(this.state.peers)) this.updateState({ peers: [...peers] });
  }

  /** Called from the shared rAF loop. */
  onTelemetrySample(telemetry: TelemetryView): void {
    this.transportSample = telemetry.transportSample;
    const { xrunCount, nanGuardFaults } = telemetry;
    if (xrunCount !== this.state.xrunCount || nanGuardFaults !== this.state.nanGuardFaults) {
      this.updateState({ xrunCount, nanGuardFaults });
    }
    const { tick } = tempoChangeAt(this.state.song, this.crdt.sampleToTick(Math.max(0, telemetry.transportSample)));
    if (tick !== this.state.tempoTick) this.updateState({ tempoTick: tick });
    const nowMs = performance.now();
    this.followCaptureState(telemetry.captureState, nowMs);
    // The engine may stop on its own, e.g. at the end of the song.
    if (
      telemetry.isPlaying !== this.state.isPlaying &&
      this.state.recordingPhase === "idle" &&
      nowMs - this.lastTransportCommandMs > TRANSPORT_SETTLE_MS
    ) {
      this.updateState({ isPlaying: telemetry.isPlaying });
      this.broadcastPresence();
    } else if (this.state.isPlaying && nowMs - this.lastPresenceSentMs >= PRESENCE_INTERVAL_MS) {
      this.broadcastPresence();
    }
  }

  /** Punch-out and the length limit stop a take without the user. */
  private followCaptureState(captureState: TelemetryView["captureState"], nowMs: number): void {
    const { recordingPhase } = this.state;
    if (recordingPhase === "idle") return;
    const capturing = captureState === 1 || captureState === 2;
    let next: RecordingPhase = recordingPhase;
    if (recordingPhase === "recording") {
      this.captureConfirmed ||= capturing;
      const neverStarted = !this.captureConfirmed && nowMs - this.lastTransportCommandMs > CAPTURE_START_TIMEOUT_MS;
      if (neverStarted || (this.captureConfirmed && !capturing)) next = captureState === 3 ? "finalizing" : "idle";
      if (neverStarted) this.updateState({ liveTakeTrackId: null });
    } else if (captureState === 0) next = "idle";
    if (next === recordingPhase) return;
    // The take of an instrument ends with the transport, here at the end of the song.
    if (recordingPhase === "recording") this.finishNoteTake();
    this.updateState({ recordingPhase: next });
    this.broadcastPresence();
  }

  private broadcastPresence(): void {
    this.lastPresenceSentMs = performance.now();
    const { isPlaying, recordingPhase, armedTrackId, punchInSample } = this.state;
    const playhead = Math.round(this.transportSample);
    const isRecording = recordingPhase === "recording";
    this.sync.sendPresence({
      playhead_sample: playhead,
      is_playing: isPlaying,
      is_recording: isRecording,
      armed_track_id: armedTrackId,
      recording_range: isRecording ? [punchInSample, Math.max(punchInSample, playhead)] : null,
      cursor: null,
    });
  }

  private sendTransport(cmd: AudioCommand): void {
    this.lastTransportCommandMs = performance.now();
    this.audio.sendCommand(cmd);
  }

  // ─── 60 Hz parameter overrides (ADR 0007 §2.2.2) ───────────────────────────

  beginParamDrag(target: PreviewTarget): boolean {
    if (this.state.role !== "editor") return false;
    this.activeDrags.set(previewTargetKey(target), { target, value: null });
    return true;
  }

  updateParamDrag(target: PreviewTarget, value: number): void {
    const drag = this.activeDrags.get(previewTargetKey(target));
    if (!drag || this.state.role !== "editor") return;
    drag.value = value;
    this.sendParamOverrideCommand(target, value);
    this.sync.sendLivePreview({ target, value });
    this.emitPreview(target, value);
  }

  /** The value a local gesture holds `target` at, or `null` if none has moved it. */
  draggedParamValue(target: PreviewTarget): number | null {
    return this.activeDrags.get(previewTargetKey(target))?.value ?? null;
  }

  /**
   * Commits once, whichever of pointerup / pointercancel / lostpointercapture comes first.
   * The commit compiles a new graph synchronously, and swapping it in clears the override.
   */
  async endParamDrag(target: PreviewTarget): Promise<void> {
    await this.endParamDrags([target]);
  }

  /** Ends a gesture over several parameters with one batch, so that it is one undo step. */
  async endParamDrags(targets: readonly PreviewTarget[]): Promise<void> {
    const moved: Array<{ target: PreviewTarget; value: number }> = [];
    for (const target of targets) {
      const key = previewTargetKey(target);
      const drag = this.activeDrags.get(key);
      this.activeDrags.delete(key);
      if (drag && drag.value !== null) moved.push({ target, value: drag.value });
    }
    if (moved.length === 0) return; // already ended, or never moved
    const label = moved.map(({ target }) => this.describeTarget(target)).join(", ");
    const writes = moved.map(({ target, value }) => this.paramWrite(target, value));
    if (this.state.role === "editor" && (await this.commit(label, writes))) return;
    for (const { target } of moved) {
      if (this.activeDrags.has(previewTargetKey(target))) continue;
      this.audio.sendCommand({ kind: "clear_param_override", target });
      const durable = this.durableValue(target);
      if (durable !== null) this.emitPreview(target, durable);
    }
  }

  /** A peer that vanishes mid-drag never commits, so its preview has to expire. */
  private showRemotePreview(target: PreviewTarget, value: number): void {
    const key = previewTargetKey(target);
    if (this.activeDrags.has(key)) return;
    this.emitPreview(target, value);
    clearTimeout(this.remotePreviewTimers.get(key));
    this.remotePreviewTimers.set(
      key,
      setTimeout(() => {
        this.remotePreviewTimers.delete(key);
        const durable = this.durableValue(target);
        if (durable !== null && !this.activeDrags.has(key)) this.emitPreview(target, durable);
      }, REMOTE_PREVIEW_MS),
    );
  }

  private emitPreview(target: PreviewTarget, value: number): void {
    for (const cb of this.previewTargetListeners.get(previewTargetKey(target)) ?? []) cb(value);
  }

  private durableValue(target: PreviewTarget): number | null {
    const song = this.crdt.getSongState();
    switch (target.kind) {
      case "track_gain":
        return song.tracks[target.trackId]?.gain_db ?? null;
      case "track_pan":
        return song.tracks[target.trackId]?.pan ?? null;
      case "route_gain":
        return song.routes[target.routeId]?.gain_db ?? null;
      case "plugin_param":
        return song.plugin_params[`${target.pluginId}:${target.paramId}`] ?? this.describeParam(target)?.default ?? null;
    }
  }

  private describeParam(target: { pluginId: EntityId; paramId: number }) {
    const uri = this.state.song.plugins[target.pluginId]?.plugin_uri;
    return this.crdt
      .getBuiltinPlugins()
      .find((p) => p.uri === uri)
      ?.params.find((p) => p.param_id === target.paramId);
  }

  /** History label for a parameter edit. */
  private describeTarget(target: PreviewTarget): string {
    const { tracks, routes } = this.state.song;
    switch (target.kind) {
      case "track_gain":
        return `${tracks[target.trackId]?.name ?? ""} Gain`;
      case "track_pan":
        return `${tracks[target.trackId]?.name ?? ""} Pan`;
      case "route_gain":
        return `${tracks[routes[target.routeId]?.src_track_id ?? ""]?.name ?? ""} Send`;
      case "plugin_param":
        return this.describeParam(target)?.name ?? "Param";
    }
  }

  // ─── Transport & recording ─────────────────────────────────────────────────

  togglePlayStop(): void {
    if (this.state.recordingPhase === "recording") {
      this.stopRecording();
    } else if (this.state.isPlaying) {
      this.sendTransport({ kind: "stop" });
      this.updateState({ isPlaying: false });
      this.broadcastPresence();
    } else if (this.state.recordingPhase === "idle") {
      void this.audio.resume().catch(() => this.notify("error", "Audio engine failed — reload"));
      this.sendTransport({ kind: "play" });
      this.updateState({ isPlaying: true });
      this.broadcastPresence();
    }
  }

  returnToStart(): void {
    this.seekToSample(this.state.loopEnabled ? this.state.loopStartSample : 0);
  }

  seekToSample(sample: number): void {
    if (this.state.recordingPhase === "recording") return;
    this.transportSample = Math.min(MAX_SONG_SAMPLES, Math.max(0, Math.round(sample)));
    this.sendTransport({ kind: "seek", sample: this.transportSample });
    this.broadcastPresence();
  }

  /** Nearest grid line in ticks, or the tick itself when snap is off. */
  snapTick(tick: number): number {
    const grid = this.gridTicks();
    return grid === null ? Math.round(tick) : Math.round(tick / grid) * grid;
  }

  private gridTicks(): number | null {
    const { snapGrid, song } = this.state;
    if (snapGrid === "off") return null;
    return snapGrid === "1bar" ? ticksPerBar(song) : SNAP_TICKS[snapGrid];
  }

  toggleLoop(): void {
    const next = !this.state.loopEnabled;
    this.audio.sendCommand({
      kind: "set_loop",
      enabled: next,
      startSample: this.state.loopStartSample,
      endSample: this.state.loopEndSample,
    });
    this.updateState({ loopEnabled: next });
  }

  setLoopRange(startSample: number, endSample: number, enabled = this.state.loopEnabled): void {
    const s = Math.max(0, Math.round(startSample));
    const e = Math.max(s + RENDER_QUANTUM_SAMPLES, Math.round(endSample));
    this.audio.sendCommand({
      kind: "set_loop",
      enabled,
      startSample: s,
      endSample: e,
    });
    this.updateState({ loopEnabled: enabled, loopStartSample: s, loopEndSample: e });
  }

  toggleMetronome(): void {
    const next = !this.state.metronomeEnabled;
    this.audio.sendCommand({
      kind: "set_metronome",
      enabled: next,
      gain: this.state.metronomeGain,
    });
    this.updateState({ metronomeEnabled: next });
  }

  setMetronomeGain(gain: number): void {
    const clamped = Math.min(1, Math.max(0, gain));
    this.audio.sendCommand({
      kind: "set_metronome",
      enabled: this.state.metronomeEnabled,
      gain: clamped,
    });
    this.updateState({ metronomeGain: clamped });
  }

  cycleCountInBars(): void {
    const next: 0 | 1 | 2 =
      this.state.countInBars === 0 ? 1 : this.state.countInBars === 1 ? 2 : 0;
    this.updateState({ countInBars: next });
  }

  setSnapGrid(snapGrid: SnapGrid): void {
    this.updateState({ snapGrid });
  }

  canRecord(): boolean {
    return (
      this.state.role === "editor" &&
      this.state.sampleRateHz === CANONICAL_SAMPLE_RATE_HZ &&
      !this.state.isolationBlocked
    );
  }

  async toggleRecord(): Promise<void> {
    if (this.state.recordingPhase === "recording") return this.stopRecording();
    if (this.state.recordingPhase !== "idle" || !this.canRecord()) return;

    if (!this.state.armedTrackId) {
      const { song, selectedTrackId } = this.state;
      const tracks = orderedTracks(song).filter((t) => t.kind === "audio" || t.kind === "midi");
      const track = tracks.find((t) => t.id === selectedTrackId) ?? tracks[0];
      if (track) await this.toggleArmTrack(track.id);
    }
    if (!this.state.armedTrackId) return;
    try {
      await this.audio.resume();
    } catch {
      this.notify("error", "Audio engine failed — reload");
      return;
    }

    const punchInSample = Math.max(0, Math.round(this.transportSample));
    // Count in at the tempo in effect at the punch-in point.
    const punchInTick = this.crdt.sampleToTick(punchInSample);
    const countInTicks = ticksPerBar(this.state.song) * this.state.countInBars;
    const countInSamples = punchInSample - this.crdt.tickToSample(punchInTick - countInTicks);
    if (this.state.song.tracks[this.state.armedTrackId]?.kind === "midi") {
      this.sendTransport({ kind: "start_note_record", punchInSample, countInSamples });
      this.noteInput.startTake(this.state.armedTrackId, punchInTick);
    } else {
      this.sendTransport({
        kind: "start_record",
        punchInSample,
        countInSamples,
        autoPunchOutSample: -1,
        rtlSamples: this.state.rtlSamples ?? UNCALIBRATED_RTL_SAMPLES,
      });
    }
    this.captureConfirmed = false;
    this.updateState({
      recordingPhase: "recording",
      punchInSample,
      liveTakeTrackId: this.state.armedTrackId,
      isPlaying: true,
      lastTakeOverrun: false,
    });
    this.broadcastPresence();
  }

  stopRecording(): void {
    if (this.state.recordingPhase !== "recording") return;
    // Before the transport stops, or its position would no longer tell what was heard.
    const wasNotes = this.finishNoteTake();
    this.sendTransport({ kind: "stop_record" });
    this.updateState({ recordingPhase: wasNotes ? "idle" : "finalizing", isPlaying: false });
    this.broadcastPresence();
  }

  /** Commits the notes that were recorded, if this is such a take. Held notes end here. */
  private finishNoteTake(): boolean {
    const heardMs = performance.now();
    const endTick = Math.round(this.crdt.sampleToTick(Math.round(this.audio.heardSampleAt(heardMs))));
    const finished = this.noteInput.finishTake(endTick);
    if (!finished) return false;
    const { take, notes } = finished;
    this.updateState({ liveTakeTrackId: null });
    const track = this.crdt.getSongState().tracks[take.trackId];
    if (endTick <= take.punchInTick) this.notify("info", "Take discarded");
    else if (notes.length === 0) this.notify("info", "No notes recorded");
    else if (!track || track.deleted) this.notify("error", "Track was deleted");
    else void this.noteEditor.commitTake(take, notes, endTick);
    return true;
  }

  async toggleArmTrack(trackId: EntityId): Promise<void> {
    const track = this.state.song.tracks[trackId];
    if (this.state.role !== "editor" || this.state.recordingPhase !== "idle") return;
    if (!track || track.deleted || (track.kind !== "audio" && track.kind !== "midi")) return;
    this.noteInput.releaseAll();

    if (this.state.armedTrackId === trackId) {
      this.audio.closeInputStream();
      this.setArming({ armedTrackId: null, inputMonitorEnabled: false });
      return;
    }
    if (track.kind === "midi") {
      this.audio.closeInputStream();
      this.setArming({ armedTrackId: trackId, inputMonitorEnabled: false });
      return;
    }
    try {
      await this.openInput(this.state.inputDeviceId);
    } catch {
      this.notify("error", "Input unavailable — check microphone access");
      return;
    }
    this.setArming({ armedTrackId: trackId, inputMonitorEnabled: false });
  }

  /** Monitoring needs an open input, so it arms the track first. Turns Low-Latency on. */
  async toggleInputMonitor(trackId: EntityId): Promise<void> {
    if (this.state.role !== "editor" || this.state.song.tracks[trackId]?.kind !== "audio") return;
    if (this.state.armedTrackId !== trackId) await this.toggleArmTrack(trackId);
    if (this.state.armedTrackId !== trackId) return;
    const inputMonitorEnabled = !this.state.inputMonitorEnabled;
    this.setArming({
      inputMonitorEnabled,
      lowLatencyMode: inputMonitorEnabled || this.state.lowLatencyMode,
    });
  }

  private openInput(deviceId: string): Promise<void> {
    return this.audio.openInputStream(deviceId === "default" ? undefined : deviceId);
  }

  private setArming(
    partial: Partial<Pick<DawUiSnapshot, "armedTrackId" | "inputMonitorEnabled" | "lowLatencyMode" | "inputChannelMode">>,
  ): void {
    this.updateState(partial);
    this.audio.sendCommand({
      kind: "arm_track",
      trackId: this.state.armedTrackId,
      inputMode: this.state.inputChannelMode,
      monitorEnabled: this.state.inputMonitorEnabled,
      lowLatencyMode: this.state.lowLatencyMode,
    });
    this.recompileAndPushGraph();
    this.broadcastPresence();
  }

  hasArmedAudioTrack(): boolean {
    const { armedTrackId, song } = this.state;
    return armedTrackId !== null && song.tracks[armedTrackId]?.kind === "audio";
  }

  isTunerShowing(): boolean {
    const { tunerOpen, rightDrawerOpen, rightDrawerTab } = this.state;
    return tunerOpen && rightDrawerOpen && rightDrawerTab === "audio" && this.hasArmedAudioTrack();
  }

  /** The tuner hears nothing until the audio context runs, which needs this click. */
  toggleTuner(): void {
    if (this.isTunerShowing()) {
      this.updateState({ tunerOpen: false });
      return;
    }
    if (!this.hasArmedAudioTrack()) return;
    void this.audio.resume().catch(() => this.notify("error", "Audio engine failed — reload"));
    this.updateState({ tunerOpen: true, rightDrawerOpen: true, rightDrawerTab: "audio", lastMintedToken: null });
  }

  setTunerA4Hz(hz: number): void {
    const tunerA4Hz = clampA4(hz);
    this.updateState({ tunerA4Hz });
    try {
      this.storage?.setItem(TUNER_A4_STORAGE_KEY, String(tunerA4Hz));
    } catch {
      // Ignore storage quota errors
    }
  }

  private loadTunerA4Hz(): number {
    try {
      return clampA4(Number.parseInt(this.storage?.getItem(TUNER_A4_STORAGE_KEY) ?? "", 10));
    } catch {
      return DEFAULT_TUNER_A4_HZ;
    }
  }

  toggleLowLatencyMode(): void {
    this.setArming({ lowLatencyMode: !this.state.lowLatencyMode });
  }

  setInputChannelMode(mode: InputChannelMode): void {
    this.setArming({ inputChannelMode: mode });
  }

  toggleOverdub(): void {
    this.updateState({ overdub: !this.state.overdub });
  }

  setAutoMuteOverlappedClips(enabled: boolean): void {
    this.updateState({ autoMuteOverlappedClips: enabled });
  }

  async setAudioDevices(inputDeviceId: string, outputDeviceId: string): Promise<void> {
    try {
      await this.audio.setDevices({
        inputDeviceId: inputDeviceId === "default" ? undefined : inputDeviceId,
        outputDeviceId: outputDeviceId === "default" ? undefined : outputDeviceId,
      });
    } catch {
      this.notify("error", "Audio device unavailable");
      return;
    }
    this.updateState({
      inputDeviceId,
      outputDeviceId,
      rtlSamples: this.loadRtlSamples(inputDeviceId, outputDeviceId),
      calibration: null,
    });
  }

  nudgeRtlSamples(delta: number): void {
    const next = Math.min(MAX_RTL_SAMPLES, Math.max(0, Math.round((this.state.rtlSamples ?? 0) + delta)));
    this.saveRtlSamples(this.state.inputDeviceId, this.state.outputDeviceId, next);
    this.updateState({ rtlSamples: next });
  }

  async runLoopbackCalibration(): Promise<void> {
    if (this.state.isCalibrating || this.state.recordingPhase !== "idle") return;
    this.updateState({ isCalibrating: true, calibration: null });
    const res = await this.audio
      .runLoopbackCalibration()
      .catch((err: unknown) => ({ ok: false as const, reason: err instanceof Error ? err.message : "" }));
    if (res.ok && res.snrRatio >= MIN_LOOPBACK_SNR_RATIO) {
      const rtlSamples = Math.min(MAX_RTL_SAMPLES, Math.max(0, Math.round(res.rtlSamples)));
      this.saveRtlSamples(this.state.inputDeviceId, this.state.outputDeviceId, rtlSamples);
      this.updateState({
        isCalibrating: false,
        rtlSamples,
        calibration: { ok: true, rtlSamples, snrRatio: res.snrRatio },
      });
    } else {
      this.updateState({
        isCalibrating: false,
        calibration: res.ok
          ? { ok: false, snrRatio: res.snrRatio, reason: SNR_TOO_LOW }
          : { ok: false, reason: shortCopy(res.reason, SNR_TOO_LOW) },
      });
    }
  }

  /** Commits a finished take (ADR 0007 §2.3.3): one batch, plus overflow mutes if needed. */
  async handleRecordingFinalized(ev: RecordingFinalizedEvent): Promise<void> {
    // An earlier take may finish uploading while the next one is already being recorded.
    if (this.state.recordingPhase !== "recording") this.updateState({ liveTakeTrackId: null });
    if (ev.status === "discarded") {
      this.notify("info", "Take discarded");
      return;
    }
    if (ev.status === "error") {
      this.notify("error", shortCopy(ev.message, "Recording failed"));
      return;
    }
    if (this.state.role !== "editor") return;

    const clipId = generateUuidV7();
    const start = ev.clipStartSample;
    const overlapped = this.state.autoMuteOverlappedClips
      ? this.clipsIntersecting(ev.trackId, start, start + ev.lengthSamples)
      : [];
    const writes = [
      ...newClipWrites(clipId, {
        trackId: ev.trackId,
        name: nextTakeName(this.state.song, ev.trackId),
        start: { type: "samples", value: start },
        assetHash: ev.asset.hash,
        assetOffsetSamples: ev.assetOffsetSamples,
        lengthSamples: ev.lengthSamples,
      }),
      ...overlapped.map((clip) =>
        cellWrite(TableId.Clip, clip.id, ClipField.Mute, { type: "bool", value: true }),
      ),
    ];
    if (ev.overrunCount > 0) {
      this.updateState({
        overrunClipIds: new Set(this.state.overrunClipIds).add(clipId),
        lastTakeOverrun: true,
      });
    }
    const commits = [this.commit("Record take", writes.slice(0, MAX_WRITES_PER_BATCH), [ev.asset])];
    for (let at = MAX_WRITES_PER_BATCH; at < writes.length; at += MAX_WRITES_PER_BATCH) {
      commits.push(this.commit("Mute overlapped clips", writes.slice(at, at + MAX_WRITES_PER_BATCH)));
    }
    await Promise.all(commits);
  }

  clipStartSample(clip: ClipDto): number {
    return clipStartSample(clip, this.crdt);
  }

  /** Audible clips whose half-open sample interval intersects `[startSample, endSample)`. */
  private clipsIntersecting(trackId: EntityId, startSample: number, endSample: number): ClipDto[] {
    return Object.values(this.crdt.getSongState().clips).filter((clip) => {
      if (clip.deleted || clip.mute || clip.track_id !== trackId) return false;
      return clipStartSample(clip, this.crdt) < endSample && startSample < clipEndSample(clip, this.crdt);
    });
  }

  // ─── Durable edits ─────────────────────────────────────────────────────────

  selectTrack(trackId: EntityId): void {
    if (trackId === this.state.selectedTrackId) return;
    this.updateState({ selectedTrackId: trackId, selectedNoteIds: new Set() });
  }

  selectClip(clipId: EntityId | null, additive = false): void {
    if (!clipId) {
      if (!additive && this.state.selectedClipIds.size > 0) this.updateState({ selectedClipIds: new Set() });
      return;
    }
    const next = new Set(additive ? this.state.selectedClipIds : []);
    if (!next.delete(clipId)) next.add(clipId);
    this.updateState({
      selectedClipIds: next,
      selectedNoteIds: new Set(),
      selectedTrackId: this.state.song.clips[clipId]?.track_id ?? this.state.selectedTrackId,
    });
  }

  selectClips(clipIds: Iterable<EntityId>): void {
    this.updateState({ selectedClipIds: new Set(clipIds), selectedNoteIds: new Set() });
  }

  renameSong(title: string): Promise<boolean> {
    return this.rename(title, this.state.song.meta.title, "Rename song", (value) =>
      cellWrite(TableId.SongMeta, NIL_ENTITY_ID, SongMetaField.Title, value),
    );
  }

  renameTrack(trackId: EntityId, name: string): Promise<boolean> {
    return this.rename(name, this.state.song.tracks[trackId]?.name, "Rename track", (value) =>
      cellWrite(TableId.Track, trackId, TrackField.Name, value),
    );
  }

  renameClip(clipId: EntityId, name: string): Promise<boolean> {
    return this.rename(name, this.state.song.clips[clipId]?.name, "Rename clip", (value) =>
      cellWrite(TableId.Clip, clipId, ClipField.Name, value),
    );
  }

  /** Empty and unchanged names are ignored. */
  private async rename(
    text: string,
    current: string | undefined,
    label: string,
    write: (value: CellValueDto) => CellWriteDto,
  ): Promise<boolean> {
    const value = truncateUtf8(text.trim(), MAX_NAME_BYTES);
    if (!value || current === undefined || value === current) return false;
    return this.commit(label, [write({ type: "str", value })]);
  }

  setTrackColor(trackId: EntityId, colorRgb: number): Promise<boolean> {
    return this.editTrack(trackId, "Color", () => [TrackField.ColorRgb, { type: "u32", value: colorRgb }]);
  }

  /** Sets the tempo at the start of the song. */
  setTempo(bpmMilli: number): Promise<void> {
    return this.setTempoAt(0, bpmMilli);
  }

  /** Sets the tempo from `tick` to the next change. Audio clips keep their position in time. */
  async setTempoAt(atTick: number, bpmMilli: number): Promise<void> {
    if (!Number.isFinite(bpmMilli) || !Number.isFinite(atTick) || this.state.recordingPhase !== "idle") return;
    const { song } = this.state;
    const tick = clampTempoTick(atTick);
    const value = clampBpmMilli(bpmMilli);
    const current = tempoChangeAt(song, tick);
    if (current.tick === tick && current.bpmMilli === value) return;
    // The same event that `TempoMap` picks when several sit on one tick.
    const existing = liveTempoEvents(song, tick).sort().at(-1);
    if (!existing && tempoChanges(song).length >= MAX_TEMPO_EVENTS) {
      this.notify("error", "Too many tempo changes");
      return;
    }
    const id = existing ?? generateUuidV7();
    const write = (field: number, v: CellValueDto) => cellWrite(TableId.TempoEvent, id, field, v);
    await this.commit(`Tempo ${value / 1000}`, [
      ...(existing ? [] : [write(TempoEventField.Tick, { type: "u64", value: tick })]),
      write(TempoEventField.BpmMilli, { type: "u32", value }),
      ...(existing ? [] : [write(TempoEventField.Deleted, { type: "bool", value: false })]),
    ]);
  }

  /** Removes the change at `tick`; the tempo before it goes on. The first one always stays. */
  async deleteTempoAt(tick: number): Promise<void> {
    if (tick <= 0 || this.state.recordingPhase !== "idle") return;
    const ids = liveTempoEvents(this.state.song, tick);
    if (ids.length === 0) return;
    await this.commit(
      "Delete tempo change",
      ids.map((id) => cellWrite(TableId.TempoEvent, id, TempoEventField.Deleted, { type: "bool", value: true })),
    );
  }

  async setTimeSignature(num: number, den: number): Promise<void> {
    const { meta } = this.state.song;
    if (this.state.recordingPhase !== "idle") return;
    if (!Number.isInteger(num) || num < 1 || num > MAX_TIME_SIG_NUM || !TIME_SIG_DENS.includes(den)) return;
    if (meta.time_sig_num === num && meta.time_sig_den === den) return;
    const write = (field: number, value: number) =>
      cellWrite(TableId.SongMeta, NIL_ENTITY_ID, field, { type: "u8", value });
    await this.commit(`Time signature ${num}/${den}`, [
      write(SongMetaField.TimeSigNum, num),
      write(SongMetaField.TimeSigDen, den),
    ]);
  }

  async addTrack(kind: NewTrackKind = "audio"): Promise<void> {
    if (this.state.role !== "editor") return;
    const track = this.buildTrack(kind);
    const committed = this.commit(`Add ${track.name}`, track.writes);
    if (this.state.song.tracks[track.id]) this.selectTrack(track.id);
    await committed;
  }

  private buildTrack(kind: NewTrackKind): { id: EntityId; name: string; writes: CellWriteDto[] } {
    const { song } = this.state;
    const others = orderedTracks(song).filter((t) => t.kind !== "master");
    const id = generateUuidV7();
    const uri = kind === "synth" ? SYNTH_URI : kind === "drums" ? DRUMS_URI : null;
    const alike = others.filter((t) => (uri ? instrumentUri(song, t.id) === uri : t.kind === kind));
    const name = `${{ audio: "Track", bus: "Bus", synth: "Synth", drums: "Drums" }[kind]} ${alike.length + 1}`;
    const writes = newTrackWrites(id, {
      name,
      kind: uri ? "midi" : (kind as "audio" | "bus"),
      rank: rankAfter(others[others.length - 1]?.rank ?? null),
      // The last palette entry, Slate, is Master's.
      colorRgb: TRACK_PALETTE[others.length % (TRACK_PALETTE.length - 1)].rgb24,
      outputTrackId: song.meta.master_track_id,
    });
    if (uri) writes.push(...newPluginWrites(generateUuidV7(), { trackId: id, slotRank: rankAfter(null), uri }));
    return { id, name, writes };
  }

  toggleTrackMute(trackId: EntityId): Promise<boolean> {
    return this.editTrack(trackId, "Mute", (t) => [TrackField.Mute, { type: "bool", value: !t.mute }]);
  }

  toggleTrackSolo(trackId: EntityId): Promise<boolean> {
    return this.editTrack(trackId, "Solo", (t) =>
      t.kind === "master" ? null : [TrackField.Solo, { type: "bool", value: !t.solo }],
    );
  }

  setTrackOutput(trackId: EntityId, outputTrackId: EntityId | null): Promise<boolean> {
    return this.editTrack(trackId, "Output", (t) =>
      t.kind === "master" ? null : [TrackField.OutputTrackId, { type: "opt_entity_id", value: outputTrackId }],
    );
  }

  async deleteTrack(trackId: EntityId): Promise<void> {
    if (this.state.armedTrackId === trackId) {
      if (this.state.recordingPhase !== "idle") return;
      await this.toggleArmTrack(trackId);
    }
    await this.editTrack(trackId, "Delete", (t) =>
      t.kind === "master" ? null : [TrackField.Deleted, { type: "bool", value: true }],
    );
  }

  private async editTrack(
    trackId: EntityId,
    action: string,
    edit: (track: SongStateDto["tracks"][string]) => [fieldId: number, value: CellValueDto] | null,
  ): Promise<boolean> {
    const track = this.state.song.tracks[trackId];
    const change = track && !track.deleted ? edit(track) : null;
    if (!change) return false;
    return this.commit(`${action} ${track.name}`, [cellWrite(TableId.Track, trackId, ...change)]);
  }

  async addRoute(srcTrackId: EntityId, dstTrackId: EntityId): Promise<void> {
    const { tracks } = this.state.song;
    const src = tracks[srcTrackId];
    const dst = tracks[dstTrackId];
    if (!src || !dst || src.kind === "master" || (dst.kind !== "bus" && dst.kind !== "master")) return;
    await this.commit(
      `Send ${src.name} to ${dst.name}`,
      newRouteWrites(generateUuidV7(), { srcTrackId, dstTrackId, gainDb: 0 }),
    );
  }

  async editRoute(routeId: EntityId, edit: "mute" | "pre_fader" | "delete"): Promise<void> {
    const route = this.state.song.routes[routeId];
    if (!route || route.deleted) return;
    const [field, value] = {
      mute: [RouteField.Mute, !route.mute] as const,
      pre_fader: [RouteField.PreFader, !route.pre_fader] as const,
      delete: [RouteField.Deleted, true] as const,
    }[edit];
    const label = { mute: "Mute send", pre_fader: "Pre/post send", delete: "Remove send" }[edit];
    await this.commit(label, [cellWrite(TableId.Route, routeId, field, { type: "bool", value })]);
  }

  async deleteSelectedClips(): Promise<void> {
    const writes = [...this.state.selectedClipIds]
      .filter((id) => this.state.song.clips[id]?.deleted === false)
      .map((id) => cellWrite(TableId.Clip, id, ClipField.Deleted, { type: "bool", value: true }));
    if (writes.length === 0 || this.state.role !== "editor") return;
    this.updateState({ selectedClipIds: new Set() });
    await this.commitChunked(writes.length === 1 ? "Delete clip" : "Delete clips", writes);
  }

  async moveClips(moves: readonly ClipMove[]): Promise<void> {
    const writes: CellWriteDto[] = [];
    for (const { clipId, start, trackId } of moves) {
      const clip = this.state.song.clips[clipId];
      if (!clip || clip.deleted) continue;
      if (clip.start.type !== start.type || clip.start.value !== start.value) {
        writes.push(cellWrite(TableId.Clip, clipId, ClipField.Start, { type: "timeline_pos", value: start }));
      }
      if (clip.track_id !== trackId) {
        writes.push(cellWrite(TableId.Clip, clipId, ClipField.TrackId, { type: "entity_id", value: trackId }));
      }
    }
    if (writes.length > 0) await this.commitChunked(moves.length === 1 ? "Move clip" : "Move clips", writes);
  }

  /** Moves the end of a MIDI clip. Notes past it are kept, silent. */
  async resizeMidiClip(clipId: EntityId, lengthTicks: number): Promise<void> {
    const clip = this.state.song.clips[clipId];
    const value = Math.max(1, Math.round(lengthTicks));
    if (clip?.kind !== "midi" || clip.deleted || clip.length_ticks === value) return;
    await this.commit("Resize clip", [cellWrite(TableId.Clip, clipId, ClipField.LengthTicks, { type: "u64", value })]);
  }

  async setClipFade(clipId: EntityId, edge: "in" | "out", samples: number): Promise<void> {
    const field = edge === "in" ? ClipField.FadeInSamples : ClipField.FadeOutSamples;
    await this.commit(`Fade ${edge}`, [
      cellWrite(TableId.Clip, clipId, field, { type: "u32", value: Math.max(0, Math.round(samples)) }),
    ]);
  }

  takesOf(clipId: EntityId): TakeGroup | null {
    return takeGroups(this.state.song, this.crdt).get(clipId) ?? null;
  }

  /** Makes one take audible and mutes the others. */
  async chooseTake(clipId: EntityId): Promise<void> {
    const group = this.takesOf(clipId);
    if (!group || this.state.role !== "editor") return;
    const writes = group.takes
      .filter((c) => c.mute === (c.id === clipId))
      .map((c) => cellWrite(TableId.Clip, c.id, ClipField.Mute, { type: "bool", value: c.id !== clipId }));
    this.updateState({ selectedClipIds: new Set([clipId]) });
    if (writes.length > 0) await this.commitChunked(`Choose ${this.state.song.clips[clipId].name}`, writes);
  }

  /** Moves on to the next take of the selected clip. */
  async cycleTake(): Promise<void> {
    const [clipId] = this.state.selectedClipIds;
    const group = clipId === undefined ? null : this.takesOf(clipId);
    if (group) await this.chooseTake(group.takes[group.number % group.takes.length].id);
  }

  /** Mutes the selected clips, or unmutes them when all are muted already. */
  async toggleSelectedClipsMute(): Promise<void> {
    const clips = this.selectedClips();
    const mute = clips.some((c) => !c.mute);
    const writes = clips
      .filter((c) => c.mute !== mute)
      .map((c) => cellWrite(TableId.Clip, c.id, ClipField.Mute, { type: "bool", value: mute }));
    if (writes.length > 0) await this.commitChunked(mute ? "Mute clips" : "Unmute clips", writes);
  }

  /** Copies the selected clips to right after the last of them. */
  async duplicateSelectedClips(): Promise<void> {
    const clips = this.selectedClips();
    if (clips.length === 0 || this.state.role !== "editor") return;
    const { startSample, endSample } = this.extentOf(clips);
    const shift = this.crdt.sampleToTick(endSample) - this.crdt.sampleToTick(startSample);
    const ids: EntityId[] = [];
    const writes = clips.flatMap((clip) => {
      const id = generateUuidV7();
      ids.push(id);
      if (clip.kind === "midi") {
        return [
          ...newMidiClipWrites(id, {
            trackId: clip.track_id,
            name: clip.name,
            startTick: clipStartTick(clip, this.crdt) + shift,
            mute: clip.mute,
            lengthTicks: clip.length_ticks,
            offsetTicks: clip.offset_ticks,
          }),
          ...this.copyNotes(clip.id, id, 0),
        ];
      }
      return newClipWrites(id, {
        trackId: clip.track_id,
        name: clip.name,
        start:
          clip.start.type === "ticks"
            ? { type: "ticks", value: clip.start.value + shift }
            : { type: "samples", value: clip.start.value + endSample - startSample },
        mute: clip.mute,
        assetHash: clip.asset_hash,
        assetOffsetSamples: clip.asset_offset_samples,
        lengthSamples: clip.length_samples,
        gainDb: clip.gain_db,
        fadeInSamples: clip.fade_in_samples,
        fadeOutSamples: clip.fade_out_samples,
      });
    });
    const committed = this.commitChunked(clips.length === 1 ? "Duplicate clip" : "Duplicate clips", writes);
    this.selectClips(ids.filter((id) => this.state.song.clips[id]));
    await committed;
  }

  /** Copies the notes that start at or after `fromTick` to another clip. */
  private copyNotes(from: EntityId, to: EntityId, fromTick: number): CellWriteDto[] {
    return (notesByClip(this.state.song).get(from) ?? [])
      .filter((note) => note.start_tick >= fromTick)
      .map((note) => noteWrite(generateUuidV7(), { ...note, clip_id: to }));
  }

  loopSelectedClips(): void {
    const clips = this.selectedClips();
    if (clips.length === 0) return;
    const { startSample, endSample } = this.extentOf(clips);
    this.setLoopRange(startSample, endSample, true);
  }

  private selectedClips(): ClipDto[] {
    return [...this.state.selectedClipIds].map((id) => this.state.song.clips[id]).filter((c) => c && !c.deleted);
  }

  private extentOf(clips: readonly ClipDto[]): { startSample: number; endSample: number } {
    return {
      startSample: Math.min(...clips.map((c) => clipStartSample(c, this.crdt))),
      endSample: Math.max(...clips.map((c) => clipEndSample(c, this.crdt))),
    };
  }

  /** The playhead is inside the clip that `splitSelectedClipAtPlayhead` would split. */
  canSplitSelectedClip(): boolean {
    const [clip] = this.selectedClips();
    if (!clip || this.state.role !== "editor") return false;
    const { startSample, endSample } = this.extentOf([clip]);
    return this.transportSample > startSample && this.transportSample < endSample;
  }

  /** Splits at the playhead, snapped to the grid when that still lands inside the clip. */
  async splitSelectedClipAtPlayhead(): Promise<void> {
    const [clipId] = this.state.selectedClipIds;
    const clip = clipId === undefined ? undefined : this.state.song.clips[clipId];
    if (!clip || clip.deleted || this.state.role !== "editor") return;
    const { startSample, endSample } = this.extentOf([clip]);
    const playhead = Math.round(this.transportSample);
    const snapped = this.crdt.tickToSample(this.snapTick(this.crdt.sampleToTick(playhead)));
    const at = [snapped, playhead].find((s) => s > startSample && s < endSample);
    if (at === undefined) return;

    // The clip's other takes are cut at the same place, so that each part gets its own choice.
    let rightId: EntityId = clip.id;
    const writes: CellWriteDto[] = [];
    for (const take of this.takesOf(clip.id)?.takes ?? [clip]) {
      const newId = generateUuidV7();
      if (take.kind === "midi") {
        const atTick = this.crdt.sampleToTick(at);
        const offset = atTick - clipStartTick(take, this.crdt);
        if (offset <= 0 || offset >= take.length_ticks) continue;
        if (take.id === clip.id) rightId = newId;
        const offsetTicks = take.offset_ticks + offset;
        writes.push(
          cellWrite(TableId.Clip, take.id, ClipField.LengthTicks, { type: "u64", value: offset }),
          ...newMidiClipWrites(newId, {
            trackId: take.track_id,
            name: take.name,
            startTick: atTick,
            mute: take.mute,
            lengthTicks: take.length_ticks - offset,
            offsetTicks,
          }),
          ...this.copyNotes(take.id, newId, offsetTicks),
        );
        continue;
      }
      const offset = at - clipStartSample(take, this.crdt);
      if (offset <= 0 || offset >= take.length_samples) continue;
      if (take.id === clip.id) rightId = newId;
      writes.push(
        cellWrite(TableId.Clip, take.id, ClipField.LengthSamples, { type: "u64", value: offset }),
        cellWrite(TableId.Clip, take.id, ClipField.FadeOutSamples, { type: "u32", value: 0 }),
        ...newClipWrites(newId, {
          trackId: take.track_id,
          name: take.name,
          start: { type: "samples", value: at },
          mute: take.mute,
          assetHash: take.asset_hash,
          assetOffsetSamples: take.asset_offset_samples + offset,
          lengthSamples: take.length_samples - offset,
          gainDb: take.gain_db,
          fadeOutSamples: take.fade_out_samples,
        }),
      );
    }
    const committed = this.commitChunked("Split clip", writes);
    if (this.state.song.clips[rightId]) this.updateState({ selectedClipIds: new Set([rightId]) });
    await committed;
  }

  /** Places a dropped file on `trackId`, or on a new track when that is not an audio track. */
  async importAudioFile(file: File, trackId: EntityId | null, startSample: number): Promise<void> {
    if (this.state.role !== "editor") return;
    let asset: AudioAssetDto;
    try {
      asset = await this.audio.importAudioFile(file);
    } catch {
      this.notify("error", "Import failed — unsupported file");
      return;
    }
    const existing = trackId ? this.state.song.tracks[trackId] : undefined;
    const track = existing?.kind === "audio" && !existing.deleted ? null : this.buildTrack("audio");
    const name = truncateUtf8(file.name.replace(/\.[^.]+$/, ""), 64);
    const writes = newClipWrites(generateUuidV7(), {
      trackId: track?.id ?? trackId!,
      name,
      start: { type: "samples", value: startSample },
      assetHash: asset.hash,
      assetOffsetSamples: 0,
      lengthSamples: asset.total_samples,
    });
    await this.commit(`Import ${name}`, [...(track?.writes ?? []), ...writes], [asset]);
  }

  async addPlugin(trackId: EntityId, pluginUri: string): Promise<void> {
    const chain = Object.values(this.state.song.plugins)
      .filter((p) => !p.deleted && p.track_id === trackId)
      .sort((a, b) => compareByRankAndId({ rank: a.slot_rank, id: a.id }, { rank: b.slot_rank, id: b.id }));
    const slotRank = rankAfter(chain[chain.length - 1]?.slot_rank ?? null);
    const name = this.crdt.getBuiltinPlugins().find((p) => p.uri === pluginUri)?.name ?? pluginUri;
    await this.commit(`Add ${name}`, newPluginWrites(generateUuidV7(), { trackId, slotRank, uri: pluginUri }));
  }

  async togglePluginBypass(pluginId: EntityId): Promise<void> {
    const plugin = this.state.song.plugins[pluginId];
    if (!plugin || plugin.deleted) return;
    await this.commit("Plugin bypass", [
      cellWrite(TableId.Plugin, pluginId, PluginField.Bypass, { type: "bool", value: !plugin.bypass }),
    ]);
  }

  async removePlugin(pluginId: EntityId): Promise<void> {
    await this.commit("Remove plugin", [
      cellWrite(TableId.Plugin, pluginId, PluginField.Deleted, { type: "bool", value: true }),
    ]);
  }

  /** For toggles, which have no drag to preview. */
  async setPluginParam(pluginId: EntityId, paramId: number, value: number): Promise<void> {
    const target = { kind: "plugin_param" as const, pluginId, paramId };
    await this.commit(this.describeTarget(target), [this.paramWrite(target, value)]);
  }

  private async commitChunked(label: string, writes: CellWriteDto[]): Promise<void> {
    const commits: Array<Promise<boolean>> = [];
    for (let at = 0; at < writes.length; ) {
      let end = Math.min(at + MAX_WRITES_PER_BATCH, writes.length);
      // The server refuses a new entity whose fields are spread over two batches.
      while (end < writes.length && writes[end][0].entity_id === writes[end - 1][0].entity_id) end -= 1;
      commits.push(this.commit(label, writes.slice(at, end)));
      at = end;
    }
    await Promise.all(commits);
  }

  /**
   * Applies a batch locally before returning, then waits for the server's ack.
   * Resolves to `false`, with a notice, if it was refused.
   */
  private async commit(label: string, writes: CellWriteDto[], assets: AudioAssetDto[] = []): Promise<boolean> {
    if (this.state.role !== "editor") return false;
    const batch: ChangeBatchDto = {
      batch_id: generateUuidV7(),
      // Placeholder: the sync client owns the clock and stamps every batch itself.
      hlc: { wall_ms: 0, counter: 0, actor_id: this.sync.getAssignedActorId() ?? "" },
      label: truncateUtf8(label, 128),
      assets,
      writes,
    };
    return this.settle(this.sync.applyBatch(batch));
  }

  private async settle(request: Promise<unknown>): Promise<boolean> {
    try {
      await request;
      return true;
    } catch {
      // Not on teardown, which rejects everything still queued.
      if (this.unsubscribers.length > 0) this.notify("error", "Edit rejected");
      return false;
    }
  }

  // ─── Undo, history & agent tokens ──────────────────────────────────────────

  async undo(): Promise<void> {
    if (this.sync.canUndo()) await this.settle(this.sync.undo());
  }

  async redo(): Promise<void> {
    if (this.sync.canRedo()) await this.settle(this.sync.redo());
  }

  async refreshHistory(): Promise<void> {
    try {
      const history = await this.sync.fetchHistory(50);
      this.lastHistorySeq = Math.max(this.lastHistorySeq, history[0]?.server_seq ?? 0);
      this.updateState({ history });
    } catch {
      // Offline: the next Delta or reconnect asks again.
      this.historyLoaded = false;
    }
  }

  async revertBatch(targetBatchId: EntityId, label?: string): Promise<void> {
    if (this.state.role !== "editor") return;
    try {
      const { skipped_conflicts: skipped } = await this.sync.revertBatch(targetBatchId, label);
      this.notify("info", skipped > 0 ? `Reverted — ${skipped} skipped` : "Reverted");
    } catch {
      this.notify("error", "Revert failed");
      return;
    }
    await this.refreshHistory();
  }

  async refreshAgentTokens(): Promise<void> {
    if (this.state.role !== "editor") return;
    try {
      this.updateState({ agentTokens: await this.sync.listAgentTokens() });
    } catch {
      this.notify("error", "Tokens unavailable");
    }
  }

  async createAgentToken(label: string, role: Role): Promise<void> {
    if (this.state.role !== "editor") return;
    try {
      this.updateState({ lastMintedToken: await this.sync.createAgentToken(label.trim() || "Agent", role) });
    } catch {
      this.notify("error", "Token not created");
      return;
    }
    await this.refreshAgentTokens();
  }

  async revokeAgentToken(tokenId: EntityId): Promise<void> {
    if (this.state.role !== "editor") return;
    try {
      await this.sync.revokeAgentToken(tokenId);
    } catch {
      this.notify("error", "Token not revoked");
    }
    await this.refreshAgentTokens();
  }

  dismissNotice(): void {
    this.updateState({ notice: null });
  }

  dismissOverrun(): void {
    this.updateState({ lastTakeOverrun: false });
  }

  private notify(level: Notice["level"], text: string): void {
    if (this.noticeTimer !== null) clearTimeout(this.noticeTimer);
    this.updateState({ notice: { level, text } });
    this.noticeTimer = setTimeout(() => {
      this.noticeTimer = null;
      this.dismissNotice();
    }, NOTICE_MS);
  }

  // ─── Layout & View Controls ───────────────────────────────────────────────

  setZoomPxPerBeat(px: number): void {
    this.updateState({ zoomPxPerBeat: Math.min(480, Math.max(2, px)) });
  }

  zoomIn(): void {
    this.setZoomPxPerBeat(this.state.zoomPxPerBeat * 1.25);
  }

  zoomOut(): void {
    this.setZoomPxPerBeat(this.state.zoomPxPerBeat / 1.25);
  }

  setHeaderWidthPx(px: number): void {
    this.updateState({
      headerWidthPx: Math.min(LAYOUT.headerWidthMax, Math.max(LAYOUT.headerWidthMin, Math.round(px))),
    });
  }

  setLaneHeightMode(mode: LaneHeightMode): void {
    this.updateState({ laneHeightMode: mode });
  }

  setTempoLane(open: boolean): void {
    this.updateState({ tempoLane: open });
  }

  showDockTab(tab: DockTab): void {
    this.updateState({ dockOpen: true, dockTab: tab });
  }

  toggleDockTab(tab: DockTab): void {
    if (this.state.dockOpen && this.state.dockTab === tab) {
      this.updateState({ dockOpen: false });
    } else {
      this.updateState({ dockOpen: true, dockTab: tab });
    }
  }

  toggleRightDrawerTab(tab: RightDrawerTab): void {
    const open = !(this.state.rightDrawerOpen && this.state.rightDrawerTab === tab);
    // A minted secret is shown once, so it must not be there when the drawer comes back.
    this.updateState({ rightDrawerOpen: open, rightDrawerTab: tab, lastMintedToken: null });
    if (open && tab === "activity") {
      void this.refreshHistory();
      if (this.state.activitySubTab === "tokens") void this.refreshAgentTokens();
    }
  }

  setActivitySubTab(sub: ActivitySubTab): void {
    if (sub === "tokens" && this.state.role !== "editor") return;
    this.updateState({ activitySubTab: sub, lastMintedToken: null });
    if (sub === "tokens") void this.refreshAgentTokens();
  }

  // ─── Helpers ──────────────────────────────────────────────────────────────

  private scheduleHistoryRefresh(): void {
    if (this.historyDebounceTimer !== null) {
      clearTimeout(this.historyDebounceTimer);
    }
    this.historyDebounceTimer = setTimeout(() => {
      this.historyDebounceTimer = null;
      void this.refreshHistory();
    }, this.historyDebounceMs);
  }

  private recompileAndPushGraph(): void {
    const { lowLatencyMode, armedTrackId, selectedTrackId } = this.state;
    const compiled = this.crdt.compileGraph({
      lowLatencyArmedTrackId: lowLatencyMode ? armedTrackId : null,
    });
    this.graphWriteSeq += 1;
    this.audio.applyCompiledGraph(compiled.binaryGraph, this.graphWriteSeq);
    // The new graph clears every override, including those of a drag still in progress.
    for (const { target, value } of this.activeDrags.values()) {
      if (value !== null) this.sendParamOverrideCommand(target, value);
    }

    const song = this.crdt.getSongState();
    const assets = Object.values(song.audio_assets);
    const assetKey = assets.map((a) => `${a.hash}:${a.peaks_hash}`).join();
    if (assetKey !== this.syncedAssets) {
      this.syncedAssets = assetKey;
      this.audio.syncSongAssets(assets);
    }
    const selected = selectedTrackId ? song.tracks[selectedTrackId] : undefined;
    this.keepLoopOnItsBars(song);
    this.updateState({
      song,
      trackSlotById: compiled.trackSlotById,
      diagnostics: compiled.diagnostics,
      selectedTrackId: selected && !selected.deleted ? selectedTrackId : (orderedTracks(song)[0]?.id ?? null),
    });
  }

  /** The loop is kept in samples; when the tempo changes, it follows its bars. */
  private keepLoopOnItsBars(next: SongStateDto): void {
    const before = TempoMap.fromEvents(Object.values(this.state.song.tempo_events));
    const after = TempoMap.fromEvents(Object.values(next.tempo_events));
    const same =
      before.segments.length === after.segments.length &&
      before.segments.every(
        (s, i) => s.startTick === after.segments[i].startTick && s.bpmMilli === after.segments[i].bpmMilli,
      );
    if (same) return;
    const move = (sample: number) => after.tickToSample(before.sampleToTick(sample));
    this.setLoopRange(move(this.state.loopStartSample), move(this.state.loopEndSample));
  }

  private sendParamOverrideCommand(target: PreviewTarget, value: number): void {
    let cmd: AudioCommand;
    switch (target.kind) {
      case "track_gain":
        cmd = { kind: "set_track_gain", trackId: target.trackId, gainDb: value };
        break;
      case "track_pan":
        cmd = { kind: "set_track_pan", trackId: target.trackId, pan: value };
        break;
      case "route_gain":
        cmd = { kind: "set_route_gain", routeId: target.routeId, gainDb: value };
        break;
      case "plugin_param":
        cmd = {
          kind: "set_plugin_param",
          pluginId: target.pluginId,
          paramId: target.paramId,
          value,
        };
        break;
    }
    this.audio.sendCommand(cmd);
  }

  private paramWrite(target: PreviewTarget, rawValue: number): CellWriteDto {
    // Same rounding as the server's f32 cells.
    const value: CellValueDto = { type: "finite_f32", value: Math.fround(rawValue) };
    switch (target.kind) {
      case "track_gain":
        return cellWrite(TableId.Track, target.trackId, TrackField.GainDb, value);
      case "track_pan":
        return cellWrite(TableId.Track, target.trackId, TrackField.Pan, value);
      case "route_gain":
        return cellWrite(TableId.Route, target.routeId, RouteField.GainDb, value);
      case "plugin_param":
        return cellWrite(TableId.PluginParam, target.pluginId, target.paramId, value);
    }
  }

  private loadRtlSamples(inputId: string, outputId: string): number | null {
    if (!this.storage) return null;
    try {
      const raw = this.storage.getItem(`${RTL_STORAGE_PREFIX}${inputId}:${outputId}`);
      if (!raw) return null;
      const parsed = Number.parseInt(raw, 10);
      return Number.isFinite(parsed)
        ? Math.min(MAX_RTL_SAMPLES, Math.max(0, parsed))
        : null;
    } catch {
      return null;
    }
  }

  private saveRtlSamples(inputId: string, outputId: string, rtlSamples: number): void {
    if (!this.storage) return;
    try {
      this.storage.setItem(`${RTL_STORAGE_PREFIX}${inputId}:${outputId}`, String(rtlSamples));
    } catch {
      // Ignore storage quota errors
    }
  }

  private updateState(partial: Partial<DawUiSnapshot>): void {
    this.state = {
      ...this.state,
      ...partial,
      version: this.state.version + 1,
    };
    for (const cb of this.listeners) cb();
  }
}
