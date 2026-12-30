/**
 * Client controller for the three state tiers of ADR 0007 §2.2: durable CRDT edits, 60 Hz
 * parameter overrides, and local session state. React reads `getSnapshot()`; anything that
 * changes at frame rate goes through the imperative subscriptions instead.
 */

import {
  AudioTooLongError,
  AutomationField,
  CANONICAL_SAMPLE_RATE_HZ,
  ClipField,
  MAX_ASSET_SAMPLES,
  MAX_CLIPS,
  MAX_CLIP_GAIN_DB,
  MAX_MARKERS,
  MAX_NOTES_PER_CLIP,
  MAX_PLUGINS_PER_TRACK,
  MAX_RTL_SAMPLES,
  MAX_SONG_SAMPLES,
  MAX_SONG_TICKS,
  MAX_TEMPO_EVENTS,
  MAX_TRACKS,
  MAX_WRITES_PER_BATCH,
  MIN_GAIN_DB,
  MarkerField,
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
  type AutomationCurve,
  type AutomationTargetDto,
  type CellValueDto,
  type CellWriteDto,
  type ChangeBatchDto,
  type ClipDto,
  type CompileDiagnosticDto,
  type ConnectionStatus,
  type CrdtEnginePort,
  type CursorPosDto,
  type CursorSurface,
  type EntityId,
  type PackProgress,
  type HistoryEntryDto,
  type InputChannelMode,
  type LivePeaksPacket,
  type MidiImportPlan,
  type NoteDto,
  type PeerStateDto,
  type PluginDescriptorDto,
  type PresenceDto,
  type PresenceViewportDto,
  type PreviewTarget,
  type RecordingFinalizedEvent,
  type Role,
  type SongStateDto,
  type SyncClientPort,
  type TelemetryView,
  type TimelinePosDto,
} from "../contracts";
import { LAYOUT, TRACK_PALETTE } from "../ui/tokens";
import {
  automationTargetBounds,
  automationTargetKey,
  automationTargetToPreview,
  buildAutomationIndex,
  clampAutomationTick,
  evalAutomationAt,
  sanitizeAutomationValue,
  type AutomationIndex,
  trackAutomationTargets,
  type AutomationLaneMeta,
} from "./automation";
import { copyAutomationPoints, pasteAutomationWrites, type AutomationClipboard } from "./automationClipboard";
import { automationLaneSpec, rangeEditWrites, type CurvePoint, type RangeContext } from "./automationRange";
import { DrawKeyHold, capSteppedPoints } from "../ui/drawMode";
import type { AutomationMode, Ride } from "./automationRecorder";
import { LiveAutomation } from "./liveAutomation";
import {
  addLane,
  automationTrackId,
  hideLane,
  replaceLane,
  resolveOpenLanes,
  setLanesOpen,
  type LaneChoices,
  type OpenLanes,
} from "./automationLanes";
import { DRUM_PADS, MAX_PAD_SAMPLES_BYTES, MAX_PAD_SAMPLE_FRAMES } from "../audio/shared/drumPads";
import { padSampleBytes, padSampleKey, padSampleWrite } from "./padSamples";
import { clipEndSample, clipStartSample, clipStartTick, notesByClip } from "./clips";
import {
  MAX_NAME_BYTES,
  compareByRankAndId,
  generateUuidV7,
  planReorderRanks,
  rankAfter,
  rankBefore,
  rankBetween,
  siblingId,
  truncateUtf8,
} from "./id";
import { historyLabel } from "./historyLabel";
import { audioTakeWrites, droppedNotice, heardTick, takeLoopAt, type TakeLoop } from "./loopTakes";
import { NoteEditor } from "./noteEditor";
import {
  LocalMidiMapStore,
  MidiMapper,
  midiMapTargetKey,
  type MidiMapStore,
  type MidiMapTarget,
  type MidiMappedParamEvent,
  type MidiMapping,
  type MidiParamGesture,
  type MidiTakeoverMode,
} from "./midiMap";
import { ALL_MIDI_INPUTS, DEFAULT_KEYS_OCTAVE, DEFAULT_KEYS_VELOCITY, NoteInput, type MidiInputInfo, type MidiStatus } from "./noteInput";
import { DRUMS_URI, SAMPLER_URI, SYNTH_URI, instrumentUri, pitchRangeOf, trackNotes } from "./notes";
import { MAX_MIDI_FILE_BYTES, isMidiFile, midiImportNotice, midiImportWrites, splitWrites, withoutExtension } from "./midiFiles";
import { AudioQuantizer, type AudioQuantizePreview } from "./audioQuantize";
import { MIN_SWIPE_SAMPLES, crossfadeOf, fragmentWrites, planSwipe } from "./comp";
import { alternativesOf, areAlternatives, isWholeTakes, takeGroups, type TakeGroup } from "./takes";
import { curveTag } from "./curves";
import { LocalPresetStore, PresetStoreError, type PresetStore, type PresetStoreProblem } from "./presetStore";
import { Auditioner } from "./audition";
import { PatchLoader } from "./patchLoader";
import { LocalPatchStore, type PatchStore } from "./patchStore";
import { LoadedPresets, type LoadedPreset } from "./loadedPresets";
import { isPresetLoaded, presetTarget, presetValues, userPresetKey, type PresetItem } from "./presets";
import { MAX_TOTAL_PLUGINS, planInsertRank } from "./dragSession";
import { clampBpmMilli, clampTempoTick, tempoChangeAt, tempoChanges } from "./tempoChanges";
import {
  clampMarkerTick,
  defaultMarkerColorRgb,
  defaultMarkerName,
  markerSectionRangeTicks,
  orderedMarkers,
  sanitizeMarkerName,
  songEndTick,
} from "./markers";
import { TempoMap } from "./tempoMap";
import { orderedTracks, sidechainSources } from "./tracks";
import {
  cellWrite,
  newAutomationPointWrites,
  newClipWrites,
  newMarkerWrites,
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
export type NewTrackKind = "audio" | "bus" | "synth" | "piano" | "drums";
export type RightDrawerTab = "activity" | "audio" | "export";
export type CountInBars = 0 | 1 | 2;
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
  /** `null` until a track plays a sample pack. */
  /** By pack; a pack that nothing plays has none. */
  packProgress: Readonly<Record<number, PackProgress>>;
  overrunClipIds: ReadonlySet<EntityId>;

  // Transport & local session state
  isPlaying: boolean;
  recordingPhase: RecordingPhase;
  punchInSample: number;
  /** The loop that the running or last take goes round; `null` when it is linear. */
  takeLoop: TakeLoop | null;
  /** Track that shows the live waveform, until the take's clip replaces it. */
  liveTakeTrackId: EntityId | null;
  countInBars: CountInBars;
  loopEnabled: boolean;
  loopStartSample: number;
  loopEndSample: number;
  metronomeEnabled: boolean;
  metronomeGain: number;
  snapGrid: SnapGrid;
  /** Ableton-style Draw Mode (`B`): paints/erases notes and draws stepped/freehand automation. */
  drawMode: boolean;

  // Selection & Overdubbing local state
  selectedTrackId: EntityId | null;
  selectedClipIds: ReadonlySet<EntityId>;
  selectedAutomationIds: ReadonlySet<EntityId>;
  /** Automation lanes under each track that shows them, from the top; other tracks have no entry. */
  automationLanes: OpenLanes;
  /** Key of the open lane that was last used. */
  focusedAutomationLane: string | null;
  /** The lane to scroll to; a new object for every request. */
  revealedAutomationLane: { readonly key: string } | null;
  /** Tracks that show a lane per take. */
  takeLaneTrackIds: ReadonlySet<EntityId>;
  /** What moving a control does while the song plays; missing defaults to `read`. Not replicated. */
  automationModeByTrack: Readonly<Record<EntityId, AutomationMode>>;
  /** While recording a take, controls on `read` tracks write as with `touch`. */
  automationArmed: boolean;
  /** Targets that are being written now, by `previewTargetKey`. */
  automationWritingKeys: ReadonlySet<string>;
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
  audioQuantize: AudioQuantizePreview | null;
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

  // MIDI Controller Mapping (PRD 0021)
  midiMapMode: boolean;
  midiLearnTarget: MidiMapTarget | null;
  midiSelectedTargetKey: string | null;
  midiMappings: readonly MidiMapping[];
  midiTakeoverMode: MidiTakeoverMode;

  // Layout state
  zoomPxPerBeat: number;
  laneHeightMode: LaneHeightMode;
  /** `null` shows the lane only if the song has active markers. */
  markersLane: boolean | null;
  /** `null` shows the lane only if the tempo changes. */
  tempoLane: boolean | null;
  /** Tick of the change that sets the tempo at the playhead. */
  tempoTick: number;
  headerWidthPx: number;
  dockOpen: boolean;
  dockTab: DockTab;
  rightDrawerOpen: boolean;
  rightDrawerTab: RightDrawerTab;
  browserOpen: boolean;
  /** Sounds of the browser are not heard when they are picked. */
  auditionMuted: boolean;
  /** The plugin card last used. Presets go there while its track is selected. */
  focusedPluginId: EntityId | null;
  activitySubTab: ActivitySubTab;
  /** Whether collaborator cursors are drawn on Timeline & Piano Roll (PRD 0023). */
  showPeerCursors: boolean;
  /** Remote actor currently being followed, or `null` when not following (PRD 0023). */
  followingActorId: ActorId | null;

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

/** Viewport scroll sync request emitted to the timeline when Follow Mode tracks a leader. */
export interface FollowViewportRequest {
  sample: number;
  mode: "center" | "left" | "ensure-visible";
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
  /** Defaults to one in `storage`. */
  presetStore?: PresetStore;
  patchStore?: PatchStore;
  /** Defaults to one in `storage`. */
  midiMapStore?: MidiMapStore;
  /** Optional hook for Phase 2 live automation recording observers. */
  onMappedMidiParam?: (ev: MidiMappedParamEvent) => void;
  /** Defaults to the browser's; `null` where there is none. */
  requestMidi?: (() => Promise<MIDIAccess>) | null;
}

const RTL_STORAGE_PREFIX = "garageblood:rtl:";
const BROWSER_OPEN_STORAGE_KEY = "garageblood:browser-open";
const PRESET_PROBLEM: Readonly<Record<PresetStoreProblem, string>> = {
  full: "Browser storage is full — not saved",
  unavailable: "Browser storage is blocked — not saved",
  too_many: "Too many presets — delete some first",
  name_taken: "Another preset has that name",
};
const TUNER_A4_STORAGE_KEY = "garageblood:tuner-a4";
export const MIN_TUNER_A4_HZ = 432;
export const MAX_TUNER_A4_HZ = 448;
const DEFAULT_TUNER_A4_HZ = 440;
const DEFAULT_HISTORY_DEBOUNCE_MS = 250;
const PRESENCE_INTERVAL_MS = 500;
/** Cap cursor presence broadcasts at <= 15 Hz (~67 ms) (PRD 0023 §2.1). */
export const CURSOR_PRESENCE_INTERVAL_MS = 67;
/** Re-seek while following only when drift exceeds > 150 ms (7,200 samples at 48 kHz) (PRD 0023 §2.3). */
export const FOLLOW_DRIFT_GUARD_SAMPLES = 7_200;
/** Debounce window for rapid leader scrubs while following (PRD 0023 §3). */
export const FOLLOW_SCRUB_DEBOUNCE_MS = 60;
/** How long the playhead stays where a seek put it while the audio thread reports another place. */
const SEEK_REPORT_TIMEOUT_MS = 250;
/** How far playback may have gone on from there by the first report: 100 ms at 48 kHz. */
const SEEK_REPORT_WINDOW_SAMPLES = 4_800;
/** Commands take a few quanta to reach the worklet; only then can telemetry disagree with us. */
const TRANSPORT_SETTLE_MS = 300;
const CAPTURE_START_TIMEOUT_MS = 2_000;
const NOTICE_MS = 5_000;
const REMOTE_PREVIEW_MS = 2_000;
/** Held values are sent again before they expire at the peers. */
const PREVIEW_REFRESH_MS = REMOTE_PREVIEW_MS / 2;
/** A MIDI controller has no release: a knob that rests this long was let go (PRD 0021 §2.5). */
const CONTROLLER_REST_MS = 400;
/** Max window to coalesce simultaneous multi-knob CC auto-releases into 1 atomic ChangeBatch. */
const CONTROLLER_COALESCE_MS = 60;
const UNCALIBRATED_RTL_SAMPLES = -1;
const MIN_LOOPBACK_SNR_RATIO = 5.0;
const SNR_TOO_LOW = "Loopback SNR too low — check input";
const MAX_COPY_WORDS = 8;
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
  readonly midiMapper: MidiMapper;
  readonly noteEditor: NoteEditor;
  readonly audioQuantizer: AudioQuantizer;
  private readonly liveAutomation: LiveAutomation;
  private readonly drawKeyHold = new DrawKeyHold();
  readonly presetStore: PresetStore;
  readonly patches: PatchLoader;
  readonly auditioner: Auditioner;
  private readonly loadedPresets: LoadedPresets;

  private readonly checkCrossOriginIsolated: () => boolean;
  private readonly historyDebounceMs: number;
  private readonly storage: Pick<Storage, "getItem" | "setItem"> | null;

  private state: DawUiSnapshot;
  private listeners = new Set<() => void>();
  private livePeaksListeners = new Set<(pkt: LivePeaksPacket) => void>();
  private previewTargetListeners = new Map<string, Set<(value: number) => void>>();
  private followViewportListeners = new Set<(req: FollowViewportRequest) => void>();
  private unsubscribers: Array<() => void> = [];

  /** Bumped by boot/dispose; an older boot that is still awaiting must not subscribe. */
  private bootEpoch = 0;
  private audioInit: ReturnType<AudioEnginePort["init"]> | null = null;
  private graphWriteSeq = 0;
  private syncedAssets: string | null = null;
  private activeDrags = new Map<
    string,
    { target: PreviewTarget; value: number | null; curve?: "linear" | "step"; wroteAutomation?: boolean }
  >();
  private lastHistorySeq = 0;
  private historyLoaded = false;
  private historyDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private noticeTimer: ReturnType<typeof setTimeout> | null = null;
  private peerPresence = new Map<ActorId, { presence: PresenceDto; receivedAtMs: number }>();
  private controllerDeadlines = new Map<
    string,
    { target: PreviewTarget; deadlineMs: number; inputId: string | null }
  >();
  private controllerFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private lastPreviewSentMs = new Map<string, number>();
  private remotePreviewTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private lastPresenceSentMs = -Infinity;
  private lastCursorSentMs = -Infinity;
  private cursorFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private localCursor: CursorPosDto | null = null;
  private localViewport: PresenceViewportDto | null = null;
  private followSeekTimer: ReturnType<typeof setTimeout> | null = null;
  private followPendingSeekSample: number | null = null;
  private lastFollowSeekSentMs = -Infinity;
  private followLeaderName: string | null = null;
  private followLastAppliedPresence: PresenceDto | null = null;
  private followLastLeaderViewportSample: number | null = null;
  private transportSample = 0;
  /** A seek that the audio thread may not have reported yet. */
  private pendingSeek: { to: number; untilMs: number } | null = null;
  private lastTransportCommandMs = -Infinity;
  /** The engine has confirmed the start of the current take. */
  private captureConfirmed = false;
  private automationIndex: AutomationIndex;
  private lastAutomatedValues = new Map<string, number>();
  /** `automationLanes` in the snapshot is what these come to in the song as it is. */
  private laneChoices: LaneChoices = new Map();
  private exportSession = { songId: "", apiBaseUrl: "", token: "" };
  private clipboard:
    | {
        kind: "clips";
        items: Array<{
          clip: ClipDto;
          relTrackIndex: number;
          relStartSample: number;
          relStartTick: number;
          notes: NoteDto[];
        }>;
      }
    | {
        kind: "notes";
        items: Array<{ relTick: number; lengthTicks: number; pitch: number; velocity: number }>;
      }
    | AutomationClipboard
    | null = null;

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
    this.presetStore = opts.presetStore ?? new LocalPresetStore(this.storage);
    const host = {
      crdt: this.crdt,
      getSnapshot: () => this.state,
      updateState: (partial: Partial<DawUiSnapshot>) => this.updateState(partial),
      notify: (level: Notice["level"], text: string) => this.notify(level, text),
    };
    this.noteEditor = new NoteEditor({
      ...host,
      commit: async (label, writes) => void (await this.commitChunked(label, writes)),
      gridTicks: () => this.gridTicks(),
    });
    this.audioQuantizer = new AudioQuantizer({
      ...host,
      audio: this.audio,
      commit: (label, writes) => this.commit(label, writes),
      gridTicks: () => this.gridTicks(),
      openDock: () => this.showDockTab("notes"),
    });
    this.subscribe(() => this.audioQuantizer.sync());
    this.loadedPresets = new LoadedPresets({
      getSong: () => this.state.song,
      getPlugins: () => this.crdt.getBuiltinPlugins(),
      getUserPresets: () => this.presetStore.getAll(),
    });
    this.subscribe(() => this.loadedPresets.observe());
    this.patches = new PatchLoader(
      {
        ...host,
        commit: (label, writes) => this.commit(label, writes),
        newTrack: (patch) => this.buildTrack({ patch }),
        focus: (trackId, pluginId, show) => {
          if (this.state.selectedTrackId !== trackId) this.selectTrack(trackId);
          this.focusPlugin(pluginId);
          if (show) this.showDockTab("fx");
        },
        changeStore: (change) => this.changePresets(change),
      },
      opts.patchStore ?? new LocalPatchStore(this.storage),
    );
    this.auditioner = new Auditioner({ ...host, audio: this.audio, storage: this.storage });
    this.subscribe(() => this.auditioner.sync());
    this.liveAutomation = new LiveAutomation({
      ...host,
      getIndex: () => this.automationIndex,
      heardSampleAt: (timeMs) => this.audio.heardSampleAt(timeMs),
      transportSample: () => this.transportSample,
      drags: () => this.activeDrags.values(),
      onLoopWrap: (keys, movingKey) => this.dropWrappedControllers(keys, movingKey),
      onHoldTick: () => this.refreshHeldPreviews(performance.now()),
      commit: (targets, writes) =>
        this.commitChunked(`Automate ${targets.map((t) => this.describeLane(t)).join(", ")}`, writes),
      settle: (target) => this.settleParam(target),
    });
    const midiMapStore = opts.midiMapStore ?? new LocalMidiMapStore(this.storage);
    this.midiMapper = new MidiMapper(
      {
        getRole: () => this.state.role,
        getSong: () => this.state.song,
        getPluginDescriptors: () => this.crdt.getBuiltinPlugins(),
        getArmedTrackId: () => this.state.armedTrackId,
        isPlaying: () => this.state.isPlaying,
        isRecording: () => this.state.recordingPhase === "recording",
        isLoopEnabled: () => this.state.loopEnabled,
        isAutomationArmed: () => this.state.automationArmed,
        liveParamValue: (target) => this.liveParamValue(target),
        applyParamValue: (target, value, timeMs, gesture, inputId) =>
          this.applyMidiParamValue(target, value, timeMs, gesture, inputId),
        setTrackMute: (trackId, mute) => {
          const track = this.state.song.tracks[trackId];
          if (track && !track.deleted && track.mute !== mute) void this.toggleTrackMute(trackId);
        },
        setTrackSolo: (trackId, solo) => {
          const track = this.state.song.tracks[trackId];
          if (track && !track.deleted && track.kind !== "master" && track.solo !== solo) void this.toggleTrackSolo(trackId);
        },
        setTrackArm: (trackId, armed) => {
          const isArmed = this.state.armedTrackId === trackId;
          if (isArmed !== armed) void this.toggleArmTrack(trackId);
        },
        setPluginBypass: (pluginId, bypass) => {
          const plugin = this.state.song.plugins[pluginId];
          if (plugin && !plugin.deleted && plugin.bypass !== bypass) void this.togglePluginBypass(pluginId);
        },
        setTransportPlay: (playing) => {
          if (this.state.isPlaying !== playing) this.togglePlayStop();
        },
        toggleTransportPlayStop: () => this.togglePlayStop(),
        toggleTransportRecord: () => void this.toggleRecord(),
        setTransportLoop: (enabled) => {
          if (this.state.loopEnabled !== enabled) this.toggleLoop();
        },
        setAutomationArmed: (armed) => {
          if (this.state.automationArmed !== armed) this.toggleAutomationArm();
        },
        onChange: () => this.syncMidiMapState(),
        onMappedParamChange: opts.onMappedMidiParam,
      },
      midiMapStore,
    );
    const requestMidi =
      opts.requestMidi === undefined ? globalThis.navigator?.requestMIDIAccess?.bind(navigator) : opts.requestMidi;
    this.noteInput = new NoteInput({
      ...host,
      sendCommand: (cmd) => this.audio.sendCommand(cmd),
      resumeAudio: () => void this.audio.resume().catch(() => undefined),
      heardTickAt: (timeMs) => heardTick(this.audio.heardSampleAt(timeMs), this.state.takeLoop, this.crdt),
      requestMidi: requestMidi ? () => requestMidi({ sysex: false }) : undefined,
      onMidiEvent: (inputId, event, timeMs) => this.midiMapper.handleMidiEvent(inputId, event, timeMs),
      onMidiDevicesDisconnected: (inputIds) => {
        const now = performance.now();
        this.liveAutomation.advance(now);
        const touchTargets: PreviewTarget[] = [];
        // Finalize any active CC controller touch passes for the unplugged device(s) cleanly (PRD 0021 §3).
        for (const { target, inputId } of this.controllerDeadlines.values()) {
          if (inputId === null || inputIds.includes(inputId)) touchTargets.push(target);
        }
        // Batch any active Touch-mode momentary holds from the unplugged device(s) into the same commit.
        for (const hold of this.midiMapper.detachDisconnectedMomentary(inputIds)) {
          const target = hold.resolved.previewTarget;
          const drag = target && this.activeDrags.get(previewTargetKey(target));
          if (target && drag?.curve === "step" && this.liveAutomation.modeOf(target) === "touch") {
            touchTargets.push(target);
          } else {
            this.midiMapper.applyDisconnectedMomentary(hold, now);
          }
        }
        if (touchTargets.length > 0) void this.endParamDrags(touchTargets, now);
      },
    });

    const song = this.crdt.getSongState();
    this.automationIndex = buildAutomationIndex(song, this.crdt.getBuiltinPlugins());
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
      packProgress: {},
      overrunClipIds: new Set<EntityId>(),

      isPlaying: false,
      recordingPhase: "idle",
      punchInSample: 0,
      takeLoop: null,
      liveTakeTrackId: null,
      countInBars: 1,
      loopEnabled: false,
      loopStartSample: 0,
      loopEndSample: this.crdt.tickToSample(PPQ * 16), // 4 bars in 4/4
      metronomeEnabled: false,
      metronomeGain: 0.5,
      snapGrid: "1/16",
      drawMode: false,

      selectedTrackId: orderedTracks(song)[0]?.id ?? null,
      selectedClipIds: new Set<EntityId>(),
      selectedAutomationIds: new Set<EntityId>(),
      automationLanes: new Map(),
      focusedAutomationLane: null,
      revealedAutomationLane: null,
      takeLaneTrackIds: new Set(),
      automationModeByTrack: {},
      automationArmed: true,
      automationWritingKeys: new Set<string>(),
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
      audioQuantize: null,
      keysEnabled: false,
      keysOctave: DEFAULT_KEYS_OCTAVE,
      keysVelocity: DEFAULT_KEYS_VELOCITY,
      midiStatus: "off",
      midiInputs: [],
      midiInputId: ALL_MIDI_INPUTS,
      midiChannel: 0,
      overdub: false,

      midiMapMode: false,
      midiLearnTarget: null,
      midiSelectedTargetKey: null,
      midiMappings: [],
      midiTakeoverMode: "immediate",

      zoomPxPerBeat: 48,
      laneHeightMode: "default",
      markersLane: null,
      tempoLane: null,
      tempoTick: 0,
      headerWidthPx: LAYOUT.headerWidthDefault,
      dockOpen: true,
      dockTab: "mixer",
      rightDrawerOpen: false,
      rightDrawerTab: "activity",
      browserOpen: this.loadBrowserOpen(),
      auditionMuted: this.auditioner.loadMuted(),
      focusedPluginId: null,
      tunerOpen: false,
      tunerA4Hz: this.loadTunerA4Hz(),
      activitySubTab: "history",
      showPeerCursors: true,
      followingActorId: null,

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

  /** Subscribes to Follow Mode viewport scroll requests (imperative, zero React re-renders). */
  subscribeFollowViewport(cb: (req: FollowViewportRequest) => void): () => void {
    this.followViewportListeners.add(cb);
    return () => {
      this.followViewportListeners.delete(cb);
    };
  }

  toggleShowPeerCursors(): void {
    this.updateState({ showPeerCursors: !this.state.showPeerCursors });
  }

  /** Updates local pointer cursor and schedules a throttled (<= 15 Hz) presence broadcast. */
  setLocalCursor(cursor: CursorPosDto): void {
    const sample = Math.max(0, Math.round(cursor.sample));
    const pitch = cursor.pitch !== undefined ? Math.max(0, Math.min(127, Math.round(cursor.pitch))) : undefined;
    const prev = this.localCursor;
    if (
      prev &&
      prev.track_id === cursor.track_id &&
      prev.sample === sample &&
      prev.surface === cursor.surface &&
      prev.pitch === pitch
    ) {
      return;
    }
    this.localCursor = {
      track_id: cursor.track_id,
      sample,
      ...(cursor.surface !== undefined ? { surface: cursor.surface } : {}),
      ...(pitch !== undefined ? { pitch } : {}),
    };
    this.scheduleThrottledPresence();
  }

  /** Clears local pointer cursor on pointer leave and flushes immediately (no-op if already null). */
  clearLocalCursor(surface?: CursorSurface): void {
    if (!this.localCursor) return;
    if (surface !== undefined && this.localCursor.surface !== surface) return;
    this.localCursor = null;
    if (this.state.booted) this.broadcastPresence();
  }

  /** Tracks current timeline viewport for presence; broadcasts throttled updates when followed. */
  setLocalViewport(scrollSample: number, pxPerTick: number): void {
    if (!Number.isFinite(pxPerTick) || pxPerTick <= 0) return;
    const next: PresenceViewportDto = {
      scroll_sample: Math.max(0, Math.round(scrollSample)),
      px_per_tick: pxPerTick,
    };
    const prev = this.localViewport;
    if (prev && prev.scroll_sample === next.scroll_sample && Math.abs(prev.px_per_tick - next.px_per_tick) < 1e-6) {
      return;
    }
    this.localViewport = next;
    if (this.hasFollowers()) this.scheduleThrottledPresence();
  }

  /** Enters Follow Mode for `actorId`, mirroring their playback, loop, track, dock, and viewport. */
  followPeer(actorId: ActorId): boolean {
    if (actorId === this.state.assignedActorId) return false;
    if (this.state.recordingPhase !== "idle") return false;
    const peer = this.state.peers.find((p) => p.actor_id === actorId);
    if (!peer) return false;
    if (this.wouldCreateFollowCycle(actorId)) {
      this.notify("info", `${peer.display_name} is already following you`);
      return false;
    }
    // Clicking a peer avatar is a user gesture: resume audio cleanly so followers hear immediately.
    void this.audio.resume().catch(() => this.notify("error", "Audio engine failed — reload"));
    this.clearFollowSeekTimer();
    this.followLeaderName = peer.display_name;
    this.followLastAppliedPresence = null;
    this.followLastLeaderViewportSample = null;
    this.updateState({ followingActorId: actorId });
    const entry = this.peerPresence.get(actorId);
    if (entry) {
      this.followLastAppliedPresence = entry.presence;
      this.syncFromLeader(entry, true);
    }
    this.broadcastPresence();
    return true;
  }

  /** Toggles Follow Mode for `actorId`. */
  toggleFollowPeer(actorId: ActorId): boolean {
    if (this.state.followingActorId === actorId) {
      this.unfollowPeer();
      return false;
    }
    return this.followPeer(actorId);
  }

  /** Exits Follow Mode cleanly without affecting the leader. */
  unfollowPeer(opts?: { notice?: string; pauseTransport?: boolean }): void {
    if (this.state.followingActorId === null) return;
    this.clearFollowSeekTimer();
    this.followLeaderName = null;
    this.followLastAppliedPresence = null;
    this.followLastLeaderViewportSample = null;
    if (opts?.pauseTransport && this.state.isPlaying) {
      this.sendTransport({ kind: "stop" });
      this.updateState({ followingActorId: null, isPlaying: false });
    } else {
      this.updateState({ followingActorId: null });
    }
    if (opts?.notice) this.notify("info", opts.notice);
    this.broadcastPresence();
  }

  private hasFollowers(): boolean {
    const selfId = this.state.assignedActorId;
    if (!selfId) return false;
    return this.state.peers.some(
      (p) => p.actor_id !== selfId && p.presence?.following_actor_id === selfId,
    );
  }

  private wouldCreateFollowCycle(targetActorId: ActorId): boolean {
    const selfId = this.state.assignedActorId;
    if (!selfId) return false;
    const visited = new Set<ActorId>([selfId]);
    let cur: ActorId | null | undefined = targetActorId;
    while (cur) {
      if (visited.has(cur)) return true;
      visited.add(cur);
      const actorId: ActorId = cur;
      const presence: PresenceDto | undefined =
        this.peerPresence.get(actorId)?.presence ?? this.state.peers.find((p) => p.actor_id === actorId)?.presence;
      cur = presence?.following_actor_id ?? null;
    }
    return false;
  }

  private clearFollowSeekTimer(): void {
    if (this.followSeekTimer !== null) {
      clearTimeout(this.followSeekTimer);
      this.followSeekTimer = null;
    }
    this.followPendingSeekSample = null;
  }

  private emitFollowViewport(req: FollowViewportRequest): void {
    for (const cb of this.followViewportListeners) cb(req);
  }

  private applyFollowSeek(sample: number): void {
    const clamped = Math.min(MAX_SONG_SAMPLES, Math.max(0, Math.round(sample)));
    this.lastFollowSeekSentMs = performance.now();
    this.moveTransport(clamped);
  }

  private moveTransport(sample: number): void {
    this.pendingSeek = { to: sample, untilMs: performance.now() + SEEK_REPORT_TIMEOUT_MS };
    this.transportSample = sample;
    this.sendTransport({ kind: "seek", sample });
  }

  /** Whether the telemetry is still from before the last seek. A paste right after it would go to the old place. */
  private isBeforeSeek(reported: number): boolean {
    if (!this.pendingSeek) return false;
    const { to, untilMs } = this.pendingSeek;
    const isThere = reported >= to && reported <= to + SEEK_REPORT_WINDOW_SAMPLES;
    if (!isThere && performance.now() < untilMs) return true;
    this.pendingSeek = null;
    return false;
  }

  private scheduleFollowSeek(sample: number, viewportMode: FollowViewportRequest["mode"] = "center"): void {
    const clamped = Math.min(MAX_SONG_SAMPLES, Math.max(0, Math.round(sample)));
    const elapsed = performance.now() - this.lastFollowSeekSentMs;
    if (elapsed >= FOLLOW_SCRUB_DEBOUNCE_MS) {
      this.clearFollowSeekTimer();
      this.applyFollowSeek(clamped);
      this.emitFollowViewport({ sample: clamped, mode: viewportMode });
      return;
    }
    this.followPendingSeekSample = clamped;
    if (this.followSeekTimer === null) {
      this.followSeekTimer = setTimeout(() => {
        this.followSeekTimer = null;
        const pending = this.followPendingSeekSample;
        this.followPendingSeekSample = null;
        if (pending !== null && this.state.followingActorId !== null) {
          this.applyFollowSeek(pending);
          this.emitFollowViewport({ sample: pending, mode: viewportMode });
        }
      }, FOLLOW_SCRUB_DEBOUNCE_MS - elapsed);
    }
  }

  private syncFromLeader(entry: { presence: PresenceDto; receivedAtMs: number }, initial: boolean): void {
    const { presence, receivedAtMs } = entry;
    const statePatch: Partial<DawUiSnapshot> = {};

    // 1. Mirror loop region
    if (presence.loop) {
      const start = Math.max(0, Math.round(presence.loop.start_sample));
      const end = Math.max(start + RENDER_QUANTUM_SAMPLES, Math.round(presence.loop.end_sample));
      const enabled = presence.loop.enabled;
      if (
        enabled !== this.state.loopEnabled ||
        start !== this.state.loopStartSample ||
        end !== this.state.loopEndSample
      ) {
        this.audio.sendCommand({ kind: "set_loop", enabled, startSample: start, endSample: end });
        statePatch.loopEnabled = enabled;
        statePatch.loopStartSample = start;
        statePatch.loopEndSample = end;
      }
    }

    // 2. Compute latency-compensated target sample (wrapped inside active loop)
    const nowMs = performance.now();
    const elapsedMs = presence.is_playing ? Math.max(0, nowMs - receivedAtMs) : 0;
    const elapsedSamples = Math.round((elapsedMs / 1000) * CANONICAL_SAMPLE_RATE_HZ);
    let targetSample = Math.max(0, Math.round(presence.playhead_sample + elapsedSamples));
    const effectiveLoop =
      presence.loop ??
      (this.state.loopEnabled
        ? { enabled: true, start_sample: this.state.loopStartSample, end_sample: this.state.loopEndSample }
        : null);
    if (
      effectiveLoop &&
      effectiveLoop.enabled &&
      effectiveLoop.end_sample > effectiveLoop.start_sample &&
      targetSample >= effectiveLoop.end_sample
    ) {
      const loopLen = effectiveLoop.end_sample - effectiveLoop.start_sample;
      targetSample = effectiveLoop.start_sample + ((targetSample - effectiveLoop.start_sample) % loopLen);
    }
    targetSample = Math.min(MAX_SONG_SAMPLES, Math.max(0, targetSample));

    // 3. Mirror transport with > 150 ms drift guard & ~60 ms scrub debounce
    let viewportReq: FollowViewportRequest | null = null;
    if (presence.is_playing) {
      if (initial || !this.state.isPlaying) {
        this.clearFollowSeekTimer();
        void this.audio.resume().catch(() => this.notify("error", "Audio engine failed — reload"));
        this.applyFollowSeek(targetSample);
        this.sendTransport({ kind: "play" });
        statePatch.isPlaying = true;
        viewportReq = { sample: targetSample, mode: "center" };
      } else {
        let drift = Math.abs(targetSample - this.transportSample);
        if (effectiveLoop && effectiveLoop.enabled && effectiveLoop.end_sample > effectiveLoop.start_sample) {
          const loopLen = effectiveLoop.end_sample - effectiveLoop.start_sample;
          if (
            this.transportSample >= effectiveLoop.start_sample &&
            this.transportSample < effectiveLoop.end_sample &&
            targetSample >= effectiveLoop.start_sample &&
            targetSample < effectiveLoop.end_sample
          ) {
            drift = Math.min(drift, loopLen - drift);
          }
        }
        if (drift > FOLLOW_DRIFT_GUARD_SAMPLES) {
          this.scheduleFollowSeek(targetSample, "center");
        } else {
          viewportReq = { sample: targetSample, mode: "ensure-visible" };
        }
      }
    } else {
      if (this.state.isPlaying) {
        this.clearFollowSeekTimer();
        this.sendTransport({ kind: "stop" });
        statePatch.isPlaying = false;
        if (targetSample !== this.transportSample) this.applyFollowSeek(targetSample);
        viewportReq = { sample: targetSample, mode: "ensure-visible" };
      } else if (initial) {
        this.clearFollowSeekTimer();
        if (targetSample !== this.transportSample) this.applyFollowSeek(targetSample);
        viewportReq =
          presence.viewport && presence.viewport.scroll_sample > 0
            ? { sample: presence.viewport.scroll_sample, mode: "left" }
            : { sample: targetSample, mode: "center" };
      } else if (targetSample !== this.transportSample) {
        this.scheduleFollowSeek(targetSample, "center");
      }
    }

    // 4. Mirror view: selected track, dock tab, focused plugin, horizontal scroll
    if (
      presence.selected_track_id &&
      this.state.song.tracks[presence.selected_track_id] &&
      !this.state.song.tracks[presence.selected_track_id].deleted &&
      presence.selected_track_id !== this.state.selectedTrackId
    ) {
      statePatch.selectedTrackId = presence.selected_track_id;
      statePatch.selectedNoteIds = new Set();
    }
    if (presence.dock_tab === "mixer" || presence.dock_tab === "fx" || presence.dock_tab === "notes") {
      if (!this.state.dockOpen || this.state.dockTab !== presence.dock_tab) {
        statePatch.dockOpen = true;
        statePatch.dockTab = presence.dock_tab;
      }
    }
    if (
      presence.focused_plugin_id &&
      this.state.song.plugins[presence.focused_plugin_id] &&
      !this.state.song.plugins[presence.focused_plugin_id].deleted &&
      presence.focused_plugin_id !== this.state.focusedPluginId
    ) {
      statePatch.focusedPluginId = presence.focused_plugin_id;
    }

    if (Object.keys(statePatch).length > 0) this.updateState(statePatch);

    if (
      !presence.is_playing &&
      presence.viewport &&
      presence.viewport.scroll_sample !== this.followLastLeaderViewportSample
    ) {
      this.followLastLeaderViewportSample = presence.viewport.scroll_sample;
      if (!viewportReq) {
        viewportReq = { sample: presence.viewport.scroll_sample, mode: "left" };
      }
    }
    if (viewportReq) this.emitFollowViewport(viewportReq);
  }

  private scheduleThrottledPresence(): void {
    if (!this.state.booted) return;
    const elapsed = performance.now() - this.lastCursorSentMs;
    if (elapsed >= CURSOR_PRESENCE_INTERVAL_MS) {
      this.broadcastPresence();
      return;
    }
    if (this.cursorFlushTimer === null) {
      this.cursorFlushTimer = setTimeout(() => {
        this.cursorFlushTimer = null;
        if (this.state.booted) this.broadcastPresence();
      }, CURSOR_PRESENCE_INTERVAL_MS - elapsed);
    }
  }

  /** Cached sorted/deduplicated automation lanes for the current song. */
  getAutomationIndex(): AutomationIndex {
    return this.automationIndex;
  }

  isTargetAutomated(target: PreviewTarget): boolean {
    return this.automationIndex.automatedKeys.has(previewTargetKey(target));
  }

  /**
   * Evaluates every active automation lane at `sample` (60 Hz rAF, playing or stopped)
   * and pushes changed values to imperative control subscribers (`FaderControl`, `ParamReadout`,
   * `PluginGraph`, `BoolLed`), yielding whenever a target has an active local drag or remote preview.
   */
  tickAutomationReadback(sample: number): void {
    const clampedSample = Math.max(0, Math.round(sample));
    const { lanesByKey, targetsByKey } = this.automationIndex;

    // Restore static durable value for any target that lost its automation points.
    for (const key of [...this.lastAutomatedValues.keys()]) {
      if (!lanesByKey.has(key)) {
        this.lastAutomatedValues.delete(key);
      }
    }

    for (const [key, points] of lanesByKey) {
      if (this.isParamHeld(key) || this.remotePreviewTimers.has(key)) continue;
      const val = evalAutomationAt(points, clampedSample);
      if (val === null) continue;
      const prev = this.lastAutomatedValues.get(key);
      if (prev !== undefined && Math.abs(prev - val) < 1e-6) continue;
      this.lastAutomatedValues.set(key, val);
      const target = targetsByKey.get(key);
      if (target) this.emitPreview(target, val);
    }
  }

  /**
   * Resolves once audio is up; sync connects in the background, so a server outage never
   * blocks the UI. `audio.init()` is never reached without cross-origin isolation.
   */
  async boot(cfg: { songId: string; apiBaseUrl: string; token: string }): Promise<boolean> {
    this.dispose();
    this.exportSession = { songId: cfg.songId, apiBaseUrl: cfg.apiBaseUrl, token: cfg.token };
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
      this.audio.onPackProgress((p) =>
        this.updateState({ packProgress: { ...this.state.packProgress, [p.pack]: p } }),
      ),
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
      this.unsubscribers.push(
        this.sync.onFatalError((err) => {
          const outdated = "code" in err && err.code === "unsupported_protocol";
          this.notify("error", outdated ? "This tab is out of date — reload the page" : "Session rejected — sign in again");
        }),
      );
    }

    this.updateState({
      booted: true,
      isolationBlocked: false,
      sampleRateHz: audioInfo.sampleRateHz,
      hasPerfTimer: audioInfo.hasPerfTimer,
    });
    this.midiMapper.loadForSong(cfg.songId);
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
    this.auditioner.stop();
    this.controllerDeadlines.clear();
    if (this.controllerFlushTimer !== null) clearTimeout(this.controllerFlushTimer);
    this.controllerFlushTimer = null;
    this.midiMapper.resetRuntimeState();
    this.liveAutomation.dispose();
    this.audioQuantizer.close();
    if (this.historyDebounceTimer !== null) clearTimeout(this.historyDebounceTimer);
    this.historyDebounceTimer = null;
    if (this.noticeTimer !== null) clearTimeout(this.noticeTimer);
    this.noticeTimer = null;
    if (this.cursorFlushTimer !== null) clearTimeout(this.cursorFlushTimer);
    this.cursorFlushTimer = null;
    this.clearFollowSeekTimer();
    this.followLastAppliedPresence = null;
    this.followLeaderName = null;
    this.followLastLeaderViewportSample = null;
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
    if (role !== "editor") {
      this.midiMapper.cancelLearning();
      this.drawKeyHold.cancel();
    }
    this.updateState({
      connectionStatus,
      role,
      assignedActorId: this.sync.getAssignedActorId(),
      ...(role !== "editor" ? { drawMode: false, midiMapMode: false, midiLearnTarget: null, midiSelectedTargetKey: null } : {}),
    });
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
    // Playheads & cursors move at frame rate; React only updates on roster or discrete focus/follow changes.
    const summary = (list: readonly PeerStateDto[]) =>
      JSON.stringify(
        list.map((p) => [
          p.actor_id,
          p.display_name,
          p.role,
          p.presence?.armed_track_id ?? null,
          p.presence?.is_recording ?? false,
          p.presence?.selected_track_id ?? null,
          p.presence?.focused_plugin_id ?? null,
          p.presence?.following_actor_id ?? null,
          p.presence?.is_playing ?? false,
        ]),
      );
    if (summary(peers) !== summary(this.state.peers)) this.updateState({ peers: [...peers] });

    if (this.state.followingActorId !== null) {
      const leaderId = this.state.followingActorId;
      const leader = peers.find((p) => p.actor_id === leaderId);
      if (!leader) {
        const name = this.followLeaderName ?? "Peer";
        this.unfollowPeer({ notice: `${name} left`, pauseTransport: true });
        return;
      }
      this.followLeaderName = leader.display_name;
      if (this.wouldCreateFollowCycle(leaderId)) {
        this.unfollowPeer({ notice: `${leader.display_name} is following you` });
        return;
      }
      const entry = next.get(leaderId);
      if (entry && entry.presence !== this.followLastAppliedPresence) {
        this.followLastAppliedPresence = entry.presence;
        this.syncFromLeader(entry, false);
      }
    }
  }

  /** Called from the shared rAF loop. */
  onTelemetrySample(telemetry: TelemetryView): void {
    if (!this.isBeforeSeek(telemetry.transportSample)) this.transportSample = telemetry.transportSample;
    this.liveAutomation.tick(performance.now());
    this.refreshHeldPreviews(performance.now());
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
      if (!telemetry.isPlaying) {
        this.clearControllerDrags();
        this.liveAutomation.finish();
      } else this.liveAutomation.beforeRelocation(this.transportSample);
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
    if (this.cursorFlushTimer !== null) {
      clearTimeout(this.cursorFlushTimer);
      this.cursorFlushTimer = null;
    }
    const nowMs = performance.now();
    this.lastPresenceSentMs = nowMs;
    this.lastCursorSentMs = nowMs;
    const {
      isPlaying,
      recordingPhase,
      armedTrackId,
      punchInSample,
      loopEnabled,
      loopStartSample,
      loopEndSample,
      selectedTrackId,
      dockOpen,
      dockTab,
      focusedPluginId,
      followingActorId,
    } = this.state;
    const playhead = Math.round(this.transportSample);
    const isRecording = recordingPhase === "recording";
    this.sync.sendPresence({
      playhead_sample: playhead,
      is_playing: isPlaying,
      is_recording: isRecording,
      armed_track_id: armedTrackId,
      recording_range: isRecording ? [punchInSample, Math.max(punchInSample, playhead)] : null,
      cursor: this.localCursor ? { ...this.localCursor } : null,
      loop: {
        enabled: loopEnabled,
        start_sample: loopStartSample,
        end_sample: loopEndSample,
      },
      selected_track_id: selectedTrackId,
      dock_tab: dockOpen ? dockTab : null,
      focused_plugin_id: focusedPluginId,
      viewport: this.localViewport ? { ...this.localViewport } : null,
      following_actor_id: followingActorId,
    });
  }

  private sendTransport(cmd: AudioCommand): void {
    const isTake = cmd.kind === "start_record" || cmd.kind === "start_note_record";
    this.clearControllerDrags();
    this.liveAutomation.beforeRelocation(
      isTake
        ? cmd.punchInSample - cmd.countInSamples
        : cmd.kind === "seek"
          ? cmd.sample
          : cmd.kind === "play"
            ? this.transportSample
            : null,
    );
    this.lastTransportCommandMs = performance.now();
    this.audio.sendCommand(cmd);
  }

  // ─── 60 Hz parameter overrides (ADR 0007 §2.2.2) ───────────────────────────

  beginParamDrag(target: PreviewTarget): boolean {
    if (this.state.role !== "editor") return false;
    const key = previewTargetKey(target);
    this.clearControllerTimer(key);
    this.activeDrags.set(key, { target, value: null });
    return true;
  }

  /** `timeMs` is when the hand moved, on the clock of `Event.timeStamp`. */
  updateParamDrag(
    target: PreviewTarget,
    value: number,
    timeMs = performance.now(),
    curve?: "linear" | "step",
  ): void {
    const drag = this.activeDrags.get(previewTargetKey(target));
    if (!drag || this.state.role !== "editor") return;
    drag.value = value;
    if (curve !== undefined) drag.curve = curve;
    this.sendLiveValue(target, value);
    // Last, because it may commit a pass that a loop wrap ended, and that swaps the graph.
    if (this.liveAutomation.move(target, value, timeMs, false, drag.curve)) {
      drag.wroteAutomation = true;
    }
    this.liveAutomation.updateHolding();
  }

  private sendLiveValue(target: PreviewTarget, value: number): void {
    this.sendParamOverrideCommand(target, value);
    this.sendPreview(target, value, performance.now());
    this.emitPreview(target, value);
  }

  /** The value a local gesture or a latch holds `target` at, or `null` if none has moved it. */
  draggedParamValue(target: PreviewTarget): number | null {
    const key = previewTargetKey(target);
    return this.activeDrags.get(key)?.value ?? this.liveAutomation.rides.get(key)?.value ?? null;
  }

  /** What `target` is at now: held, automated or static. For switches, which go on from there. */
  liveParamValue(target: PreviewTarget): number | null {
    return this.draggedParamValue(target) ?? this.restingValue(target);
  }

  /**
   * A value from a source that never lets go, such as a MIDI knob. The gesture ends when it has
   * been still for `CONTROLLER_REST_MS`. A pointer on the same control wins.
   */
  moveParamByController(
    target: PreviewTarget,
    value: number,
    timeMs = performance.now(),
    inputId: string | null = null,
  ): void {
    const key = previewTargetKey(target);
    const existing = this.controllerDeadlines.get(key);
    if (!existing && (this.activeDrags.has(key) || !this.beginParamDrag(target))) return;
    this.controllerDeadlines.set(key, {
      target,
      deadlineMs: performance.now() + CONTROLLER_REST_MS,
      inputId: inputId ?? existing?.inputId ?? null,
    });
    this.scheduleControllerFlush();
    this.updateParamDrag(target, value, timeMs);
  }

  /**
   * Applies an automatable parameter change driven by `MidiMapper` (PRD 0021).
   * Routes CCs through `moveParamByController` (400 ms auto-release), momentary buttons through
   * hold/release drag sessions with crisp step transitions, and discrete step buttons through
   * `setPluginParam` / latched step writes.
   */
  private applyMidiParamValue(
    target: PreviewTarget,
    value: number,
    timeMs: number,
    gesture: MidiParamGesture,
    inputId?: string,
  ): void {
    if (this.state.role !== "editor") return;
    const key = previewTargetKey(target);
    if (gesture === "cc") {
      this.moveParamByController(target, value, timeMs, inputId ?? null);
      return;
    }
    // A pointer on the same control wins. Only drags of MIDI buttons are steps.
    const held = this.activeDrags.get(key);
    if (held && held.curve !== "step" && !this.controllerDeadlines.has(key)) return;
    if (gesture === "momentary_press") {
      if (this.beginParamDrag(target)) this.updateParamDrag(target, value, timeMs, "step");
      return;
    }
    if (gesture === "momentary_release") {
      const drag = this.activeDrags.get(key);
      if (drag) {
        if (this.liveAutomation.modeOf(target) === "touch") {
          void this.endParamDrag(target, timeMs);
        } else if (drag.wroteAutomation && !this.state.isPlaying) {
          this.activeDrags.delete(key);
          this.settleParam(target);
        } else {
          this.updateParamDrag(target, value, timeMs, "step");
          void this.endParamDrag(target, timeMs);
        }
        return;
      }
      if (target.kind === "plugin_param") {
        void this.setPluginParam(target.pluginId, target.paramId, value, timeMs, "step");
      } else if (this.beginParamDrag(target)) {
        this.updateParamDrag(target, value, timeMs, "step");
        void this.endParamDrag(target, timeMs);
      }
      return;
    }
    // Discrete step (toggle / cycle / jump / bool / enum)
    this.clearControllerTimer(key);
    if (this.activeDrags.delete(key) && !this.liveAutomation.modeOf(target) && this.isTargetAutomated(target)) {
      this.settleParam(target);
    }
    if (target.kind === "plugin_param") {
      void this.setPluginParam(target.pluginId, target.paramId, value, timeMs, "step");
      return;
    }
    if (this.liveAutomation.move(target, value, timeMs, true, "step")) {
      this.liveAutomation.release([target], timeMs);
      this.sendLiveValue(target, value);
      return;
    }
    if (this.isTargetAutomated(target)) return;
    if (this.beginParamDrag(target)) {
      this.updateParamDrag(target, value, timeMs, "step");
      void this.endParamDrag(target, timeMs);
    }
  }

  // ─── MIDI Controller Mapping (PRD 0021) ────────────────────────────────────

  private syncMidiMapState(): void {
    this.updateState({
      midiMappings: this.midiMapper.getMappings(),
      midiTakeoverMode: this.midiMapper.getTakeoverMode(),
      midiLearnTarget: this.midiMapper.getLearningTarget(),
    });
  }

  private ensureMidiConnectedIfAvailable(): void {
    if (this.state.midiStatus === "off" && this.noteInput.hasMidiApi()) {
      void this.noteInput.connectMidi();
    }
  }

  toggleMidiMapMode(): void {
    this.setMidiMapMode(!this.state.midiMapMode);
  }

  setMidiMapMode(on: boolean): void {
    if (on && this.state.role !== "editor") return;
    if (!on) {
      this.midiMapper.cancelLearning();
      this.updateState({ midiMapMode: false, midiLearnTarget: null, midiSelectedTargetKey: null });
      return;
    }
    this.ensureMidiConnectedIfAvailable();
    this.updateState({ midiMapMode: true });
  }

  startMidiLearn(target: MidiMapTarget): void {
    if (this.state.role !== "editor") return;
    this.ensureMidiConnectedIfAvailable();
    this.updateState({ midiSelectedTargetKey: midiMapTargetKey(target) });
    this.midiMapper.startLearning(target);
  }

  cancelMidiLearn(): void {
    this.midiMapper.cancelLearning();
  }

  selectMidiTarget(target: MidiMapTarget | null): void {
    if (this.state.role !== "editor") return;
    if (!target) {
      this.midiMapper.cancelLearning();
      this.updateState({ midiSelectedTargetKey: null });
      return;
    }
    this.startMidiLearn(target);
  }

  clearMidiMappingsForTarget(target: MidiMapTarget): void {
    this.midiMapper.clearTarget(target);
  }

  removeMidiMapping(mappingId: string): void {
    this.midiMapper.removeMapping(mappingId);
  }

  updateMidiMapping(
    mappingId: string,
    patch: Partial<Pick<MidiMapping, "mode" | "minU" | "maxU" | "invert" | "jumpIndex">>,
  ): void {
    this.midiMapper.updateMapping(mappingId, patch);
  }

  setMidiTakeoverMode(mode: MidiTakeoverMode): void {
    this.midiMapper.setTakeoverMode(mode);
  }

  exportMidiMappingsJson(): string {
    return this.midiMapper.exportJson();
  }

  importMidiMappingsJson(text: string): { ok: boolean; count: number; error?: string } {
    const res = this.midiMapper.importJson(text);
    if (!res.ok && res.error) this.notify("error", res.error);
    return res;
  }

  /** Clears mappings for the currently selected target in MIDI Map Mode (`Backspace`/`Delete`). */
  deleteSelectedMidiMapping(): boolean {
    if (this.state.role !== "editor" || !this.state.midiMapMode || !this.state.midiSelectedTargetKey) return false;
    const key = this.state.midiSelectedTargetKey;
    const matching = this.state.midiMappings.filter((m) => midiMapTargetKey(m.target) === key);
    if (matching.length === 0) return false;
    this.midiMapper.clearTarget(matching[0].target);
    return true;
  }

  private clearControllerTimer(key: string): void {
    if (!this.controllerDeadlines.delete(key)) return;
    this.scheduleControllerFlush();
  }

  private scheduleControllerFlush(): void {
    if (this.controllerFlushTimer !== null) {
      clearTimeout(this.controllerFlushTimer);
      this.controllerFlushTimer = null;
    }
    if (this.controllerDeadlines.size === 0) return;
    const now = performance.now();
    let earliest = Infinity;
    for (const entry of this.controllerDeadlines.values()) {
      if (entry.deadlineMs < earliest) earliest = entry.deadlineMs;
    }
    let targetMs = earliest;
    const maxCoalesceMs = earliest + CONTROLLER_COALESCE_MS;
    for (const entry of this.controllerDeadlines.values()) {
      if (entry.deadlineMs > targetMs && entry.deadlineMs <= maxCoalesceMs) {
        targetMs = entry.deadlineMs;
      }
    }
    const delayMs = Math.max(0, Math.ceil(targetMs - now));
    this.controllerFlushTimer = setTimeout(() => {
      this.controllerFlushTimer = null;
      this.flushExpiredControllers();
    }, delayMs);
  }

  private flushExpiredControllers(): void {
    const now = performance.now();
    this.liveAutomation.advance(now);
    const expired: PreviewTarget[] = [];
    for (const [key, entry] of [...this.controllerDeadlines]) {
      if (entry.deadlineMs <= now) {
        this.controllerDeadlines.delete(key);
        expired.push(entry.target);
      }
    }
    if (expired.length > 0) void this.endParamDrags(expired, now);
    this.scheduleControllerFlush();
  }

  /** Knobs of a controller let go where the loop wraps, or they would write into its next pass while they rest. */
  private dropWrappedControllers(keys: readonly string[], movingKey?: string): string[] {
    const dropped = keys.filter((key) => this.controllerDeadlines.has(key));
    for (const key of dropped) {
      if (key === movingKey) continue;
      this.controllerDeadlines.delete(key);
      this.activeDrags.delete(key);
    }
    this.scheduleControllerFlush();
    return dropped;
  }

  /** Before Stop, Seek and Play: knobs of a controller let go now, not when their rest is over. */
  private clearControllerDrags(): void {
    if (this.controllerDeadlines.size === 0) return;
    this.liveAutomation.advance(performance.now());
    const resting: PreviewTarget[] = [];
    for (const [key, { target }] of [...this.controllerDeadlines]) {
      // The passes themselves end with all others, in one batch.
      if (this.liveAutomation.rides.has(key)) this.activeDrags.delete(key);
      else resting.push(target);
    }
    this.controllerDeadlines.clear();
    this.scheduleControllerFlush();
    void this.endParamDrags(resting);
  }

  private isParamHeld(key: string): boolean {
    return this.activeDrags.has(key) || this.liveAutomation.rides.has(key);
  }

  /** Every value that is not in the song yet but heard: under a hand, or latched. */
  private heldParams(): Array<{ target: PreviewTarget; value: number }> {
    const held = [...this.liveAutomation.rides.values()]
      .filter((r) => typeof this.activeDrags.get(r.lane.key)?.value !== "number")
      .map((r) => ({ target: r.lane.previewTarget, value: r.value }));
    for (const { target, value } of this.activeDrags.values()) if (value !== null) held.push({ target, value });
    return held;
  }

  private sendPreview(target: PreviewTarget, value: number, nowMs: number): void {
    this.lastPreviewSentMs.set(previewTargetKey(target), nowMs);
    this.sync.sendLivePreview({ target, value });
  }

  private refreshHeldPreviews(nowMs: number): void {
    if (this.activeDrags.size === 0 && this.liveAutomation.rides.size === 0) {
      if (this.lastPreviewSentMs.size > 0) this.lastPreviewSentMs.clear();
      return;
    }
    for (const { target, value } of this.heldParams()) {
      const sentMs = this.lastPreviewSentMs.get(previewTargetKey(target)) ?? -Infinity;
      if (nowMs - sentMs >= PREVIEW_REFRESH_MS) this.sendPreview(target, value, nowMs);
    }
  }

  /** The value with nobody's hand on it. */
  private restingValue(target: PreviewTarget): number | null {
    const lane = this.automationIndex.lanesByKey.get(previewTargetKey(target));
    return (lane && evalAutomationAt(lane, Math.max(0, this.transportSample))) ?? this.durableValue(target);
  }

  /** Gives a parameter back to its curve, or to its static value, unless something holds it again. */
  private settleParam(target: PreviewTarget): void {
    const key = previewTargetKey(target);
    if (this.isParamHeld(key)) return;
    this.audio.sendCommand({ kind: "clear_param_override", target });
    this.lastAutomatedValues.delete(key);
    const value = this.restingValue(target);
    if (value !== null) this.emitPreview(target, value);
  }

  /**
   * Commits once, whichever of pointerup / pointercancel / lostpointercapture comes first.
   * The commit compiles a new graph synchronously, and swapping it in clears the override.
   */
  async endParamDrag(target: PreviewTarget, timeMs?: number): Promise<void> {
    await this.endParamDrags([target], timeMs);
  }

  /** Ends a gesture over several parameters with one batch, so that it is one undo step. */
  async endParamDrags(targets: readonly PreviewTarget[], timeMs = performance.now()): Promise<void> {
    const moved: Array<{ target: PreviewTarget; value: number }> = [];
    for (const target of targets) {
      const key = previewTargetKey(target);
      const drag = this.activeDrags.get(key);
      this.clearControllerTimer(key);
      this.activeDrags.delete(key);
      if (drag && drag.value !== null) moved.push({ target, value: drag.value });
    }
    if (moved.length === 0) return; // already ended, or never moved
    const recorded = this.liveAutomation.release(targets, timeMs);
    this.liveAutomation.updateHolding();
    const fixed: typeof moved = [];
    for (const { target, value } of moved) {
      if (recorded.has(previewTargetKey(target))) continue;
      // The static value of an automated parameter is never heard, so there is nothing to commit.
      if (this.isTargetAutomated(target)) this.settleParam(target);
      else fixed.push({ target, value });
    }
    if (fixed.length === 0) return;
    const label = this.describeEdits(fixed);
    const writes = fixed.map(({ target, value }) => this.paramWrite(target, value));
    if (this.state.role === "editor" && (await this.commit(label, writes))) return;
    for (const { target } of fixed) this.settleParam(target);
  }

  /** A peer that vanishes mid-drag never commits, so its preview has to expire. */
  private showRemotePreview(target: PreviewTarget, value: number): void {
    const key = previewTargetKey(target);
    if (this.isParamHeld(key)) return;
    this.emitPreview(target, value);
    clearTimeout(this.remotePreviewTimers.get(key));
    this.remotePreviewTimers.set(
      key,
      setTimeout(() => {
        this.remotePreviewTimers.delete(key);
        const resting = this.restingValue(target);
        if (resting !== null && !this.isParamHeld(key)) this.emitPreview(target, resting);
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

  /** `Bass · Gain`, as in the labels of `historyLabel`. */
  private describeLane(target: PreviewTarget): string {
    const lane = this.automationLaneOf(target);
    return lane ? `${this.state.song.tracks[lane.trackId].name} · ${lane.label}` : "a parameter";
  }

  /** History label for edits that are not committed yet. */
  private describeEdits(edits: ReadonlyArray<{ target: PreviewTarget; value: number }>): string {
    return historyLabel(
      this.crdt.getSongState(),
      edits.map(({ target, value }) => ({
        target,
        from: this.durableValue(target),
        to: value,
        param: target.kind === "plugin_param" ? this.describeParam(target) : undefined,
      })),
    );
  }

  // ─── Transport & recording ─────────────────────────────────────────────────

  togglePlayStop(): void {
    if (this.state.followingActorId !== null) this.unfollowPeer();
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
    if (this.state.followingActorId !== null) this.unfollowPeer();
    this.moveTransport(Math.min(MAX_SONG_SAMPLES, Math.max(0, Math.round(sample))));
    this.broadcastPresence();
  }

  /** Nearest grid line in ticks, or the tick itself when snap is off. */
  snapTick(tick: number): number {
    const grid = this.gridTicks();
    return grid === null ? Math.round(tick) : Math.round(tick / grid) * grid;
  }

  /** The grid step around a sample, in samples; empty while snap is off. */
  gridStepAt(sample: number): [start: number, end: number] {
    const grid = this.gridTicks();
    if (grid === null) return [sample, sample];
    const step = Math.floor(this.crdt.sampleToTick(sample) / grid);
    return [this.crdt.tickToSample(step * grid), this.crdt.tickToSample((step + 1) * grid)];
  }

  gridTicks(): number | null {
    const { snapGrid, song } = this.state;
    if (snapGrid === "off") return null;
    return snapGrid === "1bar" ? ticksPerBar(song) : SNAP_TICKS[snapGrid];
  }

  toggleDrawMode(): void {
    this.setDrawMode(!this.state.drawMode);
  }

  setDrawMode(on: boolean): void {
    this.drawKeyHold.cancel();
    if (on && this.state.role !== "editor") return;
    if (this.state.drawMode !== on) this.updateState({ drawMode: on });
  }

  /** Handles bare `B` keydown (tap toggles; hold activates temporarily until keyup). */
  drawModeKeyDown(nowMs = performance.now()): void {
    if (this.state.role !== "editor") return;
    const next = this.drawKeyHold.keyDown(this.state.drawMode, nowMs);
    if (this.state.drawMode !== next) this.updateState({ drawMode: next });
  }

  /** Handles `B` keyup, distinguishing tap from momentary hold. */
  drawModeKeyUp(nowMs = performance.now()): void {
    const next = this.drawKeyHold.keyUp(nowMs);
    if (next === null) return;
    const clamped = this.state.role === "editor" && next;
    if (this.state.drawMode !== clamped) this.updateState({ drawMode: clamped });
  }

  /** Restores prior draw mode if window focus is lost while `B` is held. */
  drawModeKeyBlur(): void {
    const next = this.drawKeyHold.blur();
    if (next === null) return;
    const clamped = this.state.role === "editor" && next;
    if (this.state.drawMode !== clamped) this.updateState({ drawMode: clamped });
  }

  /** Marks that a draw stroke began while `B` was held down. */
  markDrawModeUsed(): void {
    this.drawKeyHold.markUsed();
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
    if (this.state.booted) this.broadcastPresence();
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
    if (this.state.booted) this.broadcastPresence();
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

  setCountInBars(countInBars: CountInBars): void {
    this.updateState({ countInBars });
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
    if (this.state.followingActorId !== null) this.unfollowPeer();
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

    const playhead = Math.max(0, Math.round(this.transportSample));
    const takeLoop = takeLoopAt(this.state, playhead, this.crdt);
    // Before the loop, recording starts with it.
    const punchInSample = Math.max(playhead, takeLoop?.startSample ?? 0);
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
      takeLoop,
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
    const endTick = heardTick(this.audio.heardSampleAt(heardMs), this.state.takeLoop, this.crdt);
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

  /** Commits a finished take, or every pass of a loop (ADR 0007 §2.3.3): one batch, plus overflow mutes if needed. */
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

    const { clipIds, writes, dropped } = audioTakeWrites(
      ev,
      this.state.song,
      (sample) => this.crdt.tickToSample(this.crdt.sampleToTick(sample) + ticksPerBeat(this.state.song)) - sample,
      (from, to) => (this.state.autoMuteOverlappedClips ? this.clipsIntersecting(ev.trackId, from, to) : []),
    );
    if (dropped > 0) this.notify("info", droppedNotice(clipIds.length));
    if (ev.overrunCount > 0) {
      this.updateState({
        overrunClipIds: new Set([...this.state.overrunClipIds, ...clipIds]),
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
    if (this.state.booted) this.broadcastPresence();
  }

  /** Shows or hides the automation lanes of one track. */
  setAutomationLanesOpen(trackId: EntityId, open: boolean): void {
    if (this.state.automationLanes.has(trackId) === open) return;
    this.setLaneChoices(setLanesOpen(this.laneChoices, [trackId], open));
  }

  toggleAutomationLanes(trackId: EntityId): void {
    this.setAutomationLanesOpen(trackId, !this.state.automationLanes.has(trackId));
  }

  /** Hides the lanes of every track, or shows them all if none are open. */
  toggleAllAutomationLanes(): void {
    const tracks = orderedTracks(this.state.song).map((t) => t.id);
    this.setLaneChoices(setLanesOpen(this.laneChoices, tracks, this.state.automationLanes.size === 0));
  }

  /** The lane of any parameter, open or not; `null` if nothing can automate it (any more). */
  automationLaneOf(target: PreviewTarget): AutomationLaneMeta | null {
    const { song } = this.state;
    const trackId = automationTrackId(song, target);
    if (!trackId) return null;
    const { automatedKeys } = this.automationIndex;
    const lanes = trackAutomationTargets(song, trackId, this.crdt.getBuiltinPlugins(), automatedKeys);
    const key = previewTargetKey(target);
    return lanes.find((l) => l.key === key) ?? null;
  }

  /** Opens the lane of a parameter if it is not, selects it and its track, and scrolls to it. */
  showAutomationLane(target: PreviewTarget): boolean {
    const lane = this.automationLaneOf(target);
    if (!lane) return false;
    const shown = this.state.automationLanes.get(lane.trackId) ?? [];
    if (!shown.some((l) => l.key === lane.key)) {
      this.setLaneChoices(addLane(this.laneChoices, lane.trackId, lane.key, shown));
    }
    this.selectTrack(lane.trackId);
    this.updateState({ focusedAutomationLane: lane.key, revealedAutomationLane: { key: lane.key } });
    return true;
  }

  focusAutomationLane(key: string): void {
    if (this.state.focusedAutomationLane !== key) this.updateState({ focusedAutomationLane: key });
  }

  /** Its points stay, and play. */
  hideAutomationLane(trackId: EntityId, key: string): void {
    const shown = this.state.automationLanes.get(trackId);
    if (shown) this.setLaneChoices(hideLane(this.laneChoices, trackId, key, shown));
  }

  /** Shows another parameter of the track where the lane `key` is. */
  replaceAutomationLane(trackId: EntityId, key: string, nextKey: string): void {
    const shown = this.state.automationLanes.get(trackId);
    if (!shown || key === nextKey) return;
    this.setLaneChoices(replaceLane(this.laneChoices, trackId, key, nextKey, shown));
    this.focusAutomationLane(nextKey);
  }

  /** Deletes every point of a parameter. The lane stays open. */
  async clearAutomation(target: PreviewTarget): Promise<void> {
    if (this.state.role !== "editor") return;
    const key = previewTargetKey(target);
    const lane = this.automationLaneOf(target);
    const shown = lane && this.state.automationLanes.get(lane.trackId);
    // Shown because it is automated, it would go away with its points.
    if (lane && shown?.some((l) => l.key === key)) {
      this.setLaneChoices(addLane(this.laneChoices, lane.trackId, key, shown));
    }
    const ids = Object.values(this.crdt.getSongState().automation_points)
      .filter((p) => !p.deleted && automationTargetKey(p.target) === key)
      .map((p) => p.id);
    await this.deleteAutomationPoints(ids, "Clear automation");
  }

  private setLaneChoices(choices: LaneChoices): void {
    this.laneChoices = choices;
    const automationLanes = this.resolveAutomationLanes(this.state.song);
    const visible = new Set([...automationLanes.values()].flatMap((lanes) => lanes.map((l) => l.key)));
    const { selectedAutomationIds, song } = this.state;
    // Delete must not reach points that are out of sight.
    const kept = [...selectedAutomationIds].filter((id) => {
      const point = song.automation_points[id];
      return point && visible.has(automationTargetKey(point.target));
    });
    this.updateState({
      automationLanes,
      ...(kept.length < selectedAutomationIds.size ? { selectedAutomationIds: new Set(kept) } : {}),
    });
  }

  private resolveAutomationLanes(song: SongStateDto): OpenLanes {
    return resolveOpenLanes(
      song,
      this.laneChoices,
      this.crdt.getBuiltinPlugins(),
      this.automationIndex.automatedKeys,
    );
  }

  setAutomationMode(trackId: EntityId, mode: AutomationMode): void {
    if (this.state.role !== "editor" || (this.state.automationModeByTrack[trackId] ?? "read") === mode) return;
    this.liveAutomation.finish(trackId);
    this.updateState({ automationModeByTrack: { ...this.state.automationModeByTrack, [trackId]: mode } });
  }

  toggleAutomationArm(): void {
    if (this.state.role !== "editor") return;
    if (this.state.recordingPhase === "recording") this.liveAutomation.finish();
    this.updateState({ automationArmed: !this.state.automationArmed });
  }

  /** Passes in progress, by target key, for drawing. Their samples change in place. */
  getAutomationRides(): ReadonlyMap<string, Ride> {
    return this.liveAutomation.rides;
  }

  isTrackWritingAutomation(trackId: EntityId): boolean {
    const { song, automationWritingKeys } = this.state;
    if (automationWritingKeys.size === 0) return false;
    return [...this.getAutomationRides().values()].some(
      ({ lane }) => automationTrackId(song, lane.previewTarget) === trackId,
    );
  }

  /** Pastes at the playhead, or at `atTick`; a single lane may go `onto` another target. */
  async pasteAutomation(atTick?: number, onto?: PreviewTarget): Promise<void> {
    if (this.state.role !== "editor" || this.clipboard?.kind !== "automation") return;
    const tick = atTick ?? this.crdt.sampleToTick(Math.max(0, Math.round(this.transportSample)));
    const writes = pasteAutomationWrites(
      this.clipboard,
      tick,
      this.automationRangeContext(),
      this.crdt.getBuiltinPlugins(),
      onto,
    );
    if (writes.length > 0) await this.commitChunked("Paste automation", writes);
  }

  private automationRangeContext(): RangeContext {
    return {
      song: this.crdt.getSongState(),
      index: this.automationIndex,
      tickToSample: (tick) => this.crdt.tickToSample(tick),
    };
  }

  selectAutomationPoint(pointId: EntityId | null, additive = false): void {
    if (!pointId) {
      if (!additive && this.state.selectedAutomationIds.size > 0) {
        this.updateState({ selectedAutomationIds: new Set() });
      }
      return;
    }
    const next = new Set(additive ? this.state.selectedAutomationIds : []);
    if (additive) {
      if (!next.delete(pointId)) next.add(pointId);
    } else {
      next.add(pointId);
    }
    this.updateState({ selectedAutomationIds: next });
  }

  selectAutomationPoints(pointIds: Iterable<EntityId>): void {
    this.updateState({ selectedAutomationIds: new Set(pointIds) });
  }

  /**
   * Inserts an automation point at `(tick, value)` in 1 atomic batch.
   * When the lane currently has zero points and `tick > 0`, anchors `tick = 0` at `anchorValue`
   * (or the target's static value) so the curve starts cleanly. Tombstones any existing active
   * point(s) at the exact same tick.
   */
  async addAutomationPoint(
    target: AutomationTargetDto,
    rawTick: number,
    rawValue: number,
    opts?: { curve?: AutomationCurve; anchorValue?: number },
  ): Promise<EntityId | null> {
    if (this.state.role !== "editor") return null;
    const song = this.crdt.getSongState();
    const bounds = automationTargetBounds(song, target, this.crdt.getBuiltinPlugins());
    if (!bounds) return null;
    const tick = clampAutomationTick(rawTick);
    const value = sanitizeAutomationValue(rawValue, bounds);
    const curve: AutomationCurve =
      opts?.curve ?? (bounds.isBool || (bounds.step !== null && bounds.step > 0) ? "step" : "linear");
    const targetKey = automationTargetKey(target);

    const existingOnTarget = Object.values(song.automation_points).filter(
      (p) => !p.deleted && automationTargetKey(p.target) === targetKey,
    );
    const writes: CellWriteDto[] = [];
    // Tombstone any active point(s) already occupying this tick.
    for (const pt of existingOnTarget) {
      if (pt.tick === tick) {
        writes.push(cellWrite(TableId.Automation, pt.id, AutomationField.Deleted, { type: "bool", value: true }));
      }
    }
    // Anchor tick 0 on the very first point of an empty lane when clicking past tick 0.
    if (existingOnTarget.length === 0 && tick > 0) {
      const staticVal = opts?.anchorValue ?? this.durableValue({
        ...(target.type === "track_gain"
          ? { kind: "track_gain" as const, trackId: target.value }
          : target.type === "track_pan"
            ? { kind: "track_pan" as const, trackId: target.value }
            : target.type === "route_gain"
              ? { kind: "route_gain" as const, routeId: target.value }
              : { kind: "plugin_param" as const, pluginId: target.value.plugin_id, paramId: target.value.param_id }),
      });
      if (staticVal !== null) {
        const anchorId = generateUuidV7();
        writes.push(
          ...newAutomationPointWrites(anchorId, {
            target,
            tick: 0,
            value: sanitizeAutomationValue(staticVal, bounds),
            curve,
          }),
        );
      }
    }
    const id = generateUuidV7();
    writes.push(...newAutomationPointWrites(id, { target, tick, value, curve }));
    const ok = await this.commit("Add automation point", writes);
    if (ok && this.state.song.automation_points[id]) {
      this.updateState({ selectedAutomationIds: new Set([id]) });
      return id;
    }
    return null;
  }

  /**
   * Moves one or more automation points on `target` in one atomic batch, tombstoning
   * any non-moved active point(s) occupying a destination tick.
   */
  async moveAutomationPoints(
    target: AutomationTargetDto,
    moves: ReadonlyArray<{ id: EntityId; tick: number; value: number }>,
  ): Promise<void> {
    if (this.state.role !== "editor" || moves.length === 0) return;
    const song = this.crdt.getSongState();
    const bounds = automationTargetBounds(song, target, this.crdt.getBuiltinPlugins());
    if (!bounds) return;
    const targetKey = automationTargetKey(target);
    const movedIds = new Set(moves.map((m) => m.id));
    const destTicks = new Set<number>();
    const writes: CellWriteDto[] = [];

    for (const move of moves) {
      const existing = song.automation_points[move.id];
      if (!existing || existing.deleted) continue;
      const tick = clampAutomationTick(move.tick);
      const value = sanitizeAutomationValue(move.value, bounds);
      destTicks.add(tick);
      if (existing.tick !== tick) {
        writes.push(cellWrite(TableId.Automation, move.id, AutomationField.Tick, { type: "u64", value: tick }));
      }
      if (existing.value !== value) {
        writes.push(cellWrite(TableId.Automation, move.id, AutomationField.Value, { type: "finite_f32", value }));
      }
    }
    if (writes.length === 0) return;

    // Tombstone any active point(s) on this lane whose tick was overwritten by a moved point.
    for (const pt of Object.values(song.automation_points)) {
      if (pt.deleted || movedIds.has(pt.id)) continue;
      if (automationTargetKey(pt.target) === targetKey && destTicks.has(pt.tick)) {
        writes.push(cellWrite(TableId.Automation, pt.id, AutomationField.Deleted, { type: "bool", value: true }));
      }
    }
    await this.commitChunked(
      moves.length === 1 ? "Move automation point" : "Move automation points",
      writes,
    );
  }

  async setAutomationCurve(ids: Iterable<EntityId>, curve: AutomationCurve): Promise<void> {
    if (this.state.role !== "editor") return;
    const song = this.crdt.getSongState();
    const tag = curveTag(curve);
    const writes: CellWriteDto[] = [];
    for (const id of ids) {
      const pt = song.automation_points[id];
      if (!pt || pt.deleted || pt.curve === curve) continue;
      writes.push(cellWrite(TableId.Automation, id, AutomationField.Curve, { type: "enum_tag", value: tag }));
    }
    if (writes.length > 0) await this.commitChunked(`Automation ${curve}`, writes);
  }

  async deleteAutomationPoints(
    ids: Iterable<EntityId> = this.state.selectedAutomationIds,
    label?: string,
  ): Promise<void> {
    if (this.state.role !== "editor") return;
    const song = this.crdt.getSongState();
    const writes: CellWriteDto[] = [];
    for (const id of ids) {
      const pt = song.automation_points[id];
      if (!pt || pt.deleted) continue;
      writes.push(cellWrite(TableId.Automation, id, AutomationField.Deleted, { type: "bool", value: true }));
    }
    if (writes.length === 0) return;
    this.updateState({ selectedAutomationIds: new Set() });
    await this.commitChunked(
      label ?? (writes.length === 1 ? "Delete automation point" : "Delete automation points"),
      writes,
    );
  }

  /**
   * Commits a stepped or freehand draw-mode automation stroke in ONE atomic `ChangeBatch`
   * (and ONE undo step), replacing only `[startTick, endTick)` and leaving outside untouched.
   */
  async drawAutomationStroke(
    target: AutomationTargetDto,
    stroke: {
      startTick: number;
      endTick: number;
      points: readonly CurvePoint[];
      thinTo?: number;
    },
  ): Promise<boolean> {
    if (this.state.role !== "editor" || stroke.points.length === 0) return false;
    const song = this.crdt.getSongState();
    const lane = automationLaneSpec(song, automationTargetToPreview(target), this.crdt.getBuiltinPlugins());
    if (!lane) return false;

    const startTick = clampAutomationTick(stroke.startTick);
    const endTick = Math.min(MAX_SONG_TICKS + 1, Math.max(startTick + 1, Math.round(stroke.endTick)));
    let points: CurvePoint[] = stroke.points.map((pt) => ({
      tick: clampAutomationTick(pt.tick),
      value: sanitizeAutomationValue(pt.value, lane.bounds),
      curve: lane.stepped ? "step" : pt.curve,
    }));

    // Enforce single-batch budget (`<= MAX_WRITES_PER_BATCH`) for non-thinned (stepped) strokes.
    const thinTo = lane.stepped ? undefined : stroke.thinTo;
    if (thinTo === undefined) {
      let tombstones = 0;
      for (const pt of Object.values(song.automation_points)) {
        if (pt.deleted) continue;
        const tick = clampAutomationTick(pt.tick);
        if (automationTargetKey(pt.target) === lane.key && tick >= startTick && tick < endTick) {
          tombstones += 1;
        }
      }
      // Reserve headroom for up to 2 boundary anchor points (10 writes) + curve rewrite.
      const maxPoints = Math.max(1, Math.floor((MAX_WRITES_PER_BATCH - tombstones - 16) / 5));
      points = capSteppedPoints(points, maxPoints);
    }

    const writes = rangeEditWrites([{ lane, startTick, endTick, points, thinTo }], {
      song,
      index: this.automationIndex,
      tickToSample: (tick) => this.crdt.tickToSample(tick),
    });
    if (writes.length === 0) return false;
    // More old points than one batch can replace. Several batches would take several undos.
    if (writes.length > MAX_WRITES_PER_BATCH) {
      this.notify("error", "Too many points, draw shorter");
      return false;
    }
    return this.commit("Draw automation", writes);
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

  /** Notes if any are meant, else the selected audio clip. */
  quantize(): void {
    if (this.noteEditor.targets().length > 0 || !this.audioQuantizer.openSelected()) void this.noteEditor.quantize();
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
    const old = this.state.song.clips[clipId]?.name;
    // The fragments of a take keep one name.
    const ids = this.takesOf(clipId)?.lane.pieces.filter((p) => p.clip.name === old).map((p) => p.clip.id) ?? [clipId];
    return this.rename(name, old, "Rename clip", ...ids.map((id) => (value: CellValueDto) =>
      cellWrite(TableId.Clip, id, ClipField.Name, value),
    ));
  }

  /** Empty and unchanged names are ignored. */
  private async rename(
    text: string,
    current: string | undefined,
    label: string,
    ...writes: Array<(value: CellValueDto) => CellWriteDto>
  ): Promise<boolean> {
    const value = truncateUtf8(text.trim(), MAX_NAME_BYTES);
    if (!value || current === undefined || value === current) return false;
    return this.commit(label, writes.slice(0, MAX_WRITES_PER_BATCH).map((write) => write({ type: "str", value })));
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
    // A change inside a ramp continues it.
    const curve = write(TempoEventField.Curve, { type: "enum_tag", value: curveTag(current.curve) });
    await this.commit(`Tempo ${value / 1000}`, [
      ...(existing ? [] : [write(TempoEventField.Tick, { type: "u64", value: tick })]),
      write(TempoEventField.BpmMilli, { type: "u32", value }),
      ...(existing ? [] : [curve, write(TempoEventField.Deleted, { type: "bool", value: false })]),
    ]);
  }

  /** Sets how the tempo moves from the change at or before `atTick` to the next one. */
  async setTempoCurve(atTick: number, curve: AutomationCurve): Promise<void> {
    if (this.state.recordingPhase !== "idle") return;
    const { song } = this.state;
    const change = tempoChangeAt(song, clampTempoTick(atTick));
    if (change.curve === curve) return;
    const id = liveTempoEvents(song, change.tick).sort().at(-1);
    if (!id) return;
    await this.commit(`Tempo ${curve}`, [
      cellWrite(TableId.TempoEvent, id, TempoEventField.Curve, { type: "enum_tag", value: curveTag(curve) }),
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

  /** A track of a kind, one for the plugin of an instrument preset, or one that a patch is to fill. */
  private buildTrack(
    of: NewTrackKind | { plugin: PluginDescriptorDto; preset: string } | { patch: string },
  ): { id: EntityId; name: string; writes: CellWriteDto[]; pluginId: EntityId | null } {
    const { song } = this.state;
    const others = orderedTracks(song).filter((t) => t.kind !== "master");
    const id = generateUuidV7();
    const uri =
      typeof of === "object"
        ? "patch" in of
          ? null
          : of.plugin.uri
        : { audio: null, bus: null, synth: SYNTH_URI, piano: SAMPLER_URI, drums: DRUMS_URI }[of];
    const alike = others.filter((t) =>
      uri
        ? instrumentUri(song, t.id) === uri
        : typeof of === "string"
          ? t.kind === of
          : "patch" in of && t.name.startsWith(`${truncateUtf8(of.patch, MAX_NAME_BYTES - 4)} `),
    );
    const base =
      typeof of === "string"
        ? { audio: "Track", bus: "Bus", synth: "Synth", piano: "Piano", drums: "Drums" }[of]
        : "patch" in of
          ? of.patch
          : ({ [SYNTH_URI]: "Synth", [DRUMS_URI]: "Drums" }[of.plugin.uri] ?? of.preset);
    const name = `${truncateUtf8(base, MAX_NAME_BYTES - 4)} ${alike.length + 1}`;
    const writes = newTrackWrites(id, {
      name,
      kind: of === "audio" || of === "bus" ? of : "midi",
      rank: rankAfter(others[others.length - 1]?.rank ?? null),
      // The last palette entry, Slate, is Master's.
      colorRgb: TRACK_PALETTE[others.length % (TRACK_PALETTE.length - 1)].rgb24,
      outputTrackId: song.meta.master_track_id,
    });
    const pluginId = uri ? generateUuidV7() : null;
    if (uri && pluginId) writes.push(...newPluginWrites(pluginId, { trackId: id, slotRank: rankAfter(null), uri }));
    return { id, name, writes, pluginId };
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

  /**
   * Non-destructively trims the left or right edge of an audio clip in one atomic batch (PRD 0013 §2.1).
   * Fails closed if `audio_assets[clip.asset_hash]` is missing, preserves the exact right edge on left trim
   * (including `TimelinePos::Ticks`), and shrinks the dragged edge's fade first.
   */
  async trimAudioClip(
    clipId: EntityId,
    edge: "left" | "right",
    target: { start?: TimelinePosDto; deltaSamples?: number; lengthSamples?: number },
  ): Promise<void> {
    if (this.state.role !== "editor") return;
    const song = this.crdt.getSongState();
    const clip = song.clips[clipId];
    if (!clip || clip.deleted || clip.kind !== "audio") return;
    const asset = song.audio_assets[clip.asset_hash];
    if (!asset) return;

    const origStart = clipStartSample(clip, this.crdt);
    const origOffset = clip.asset_offset_samples;
    const origLen = clip.length_samples;
    const writes: CellWriteDto[] = [];

    if (edge === "left") {
      const minD = Math.max(-origStart, -origOffset);
      const maxD = origLen - 1;
      let nextStart: TimelinePosDto;
      let actualD: number;

      if (target.start?.type === "ticks") {
        const candTick = Math.max(0, Math.round(target.start.value));
        const candStart = Math.round(this.crdt.tickToSample(candTick));
        const rawD = candStart - origStart;
        actualD = Math.min(maxD, Math.max(minD, rawD));
        nextStart =
          rawD === actualD
            ? { type: "ticks", value: candTick }
            : { type: "samples", value: origStart + actualD };
      } else {
        const rawD =
          target.deltaSamples !== undefined
            ? Math.round(target.deltaSamples)
            : target.start?.type === "samples"
              ? Math.round(target.start.value) - origStart
              : 0;
        actualD = Math.min(maxD, Math.max(minD, rawD));
        nextStart = { type: "samples", value: origStart + actualD };
      }

      if (actualD === 0) return;
      const newOffset = origOffset + actualD;
      const newLen = origLen - actualD;
      const newFadeIn = Math.min(clip.fade_in_samples, Math.max(0, newLen - clip.fade_out_samples));
      const newFadeOut = Math.min(clip.fade_out_samples, Math.max(0, newLen - newFadeIn));

      writes.push(
        cellWrite(TableId.Clip, clipId, ClipField.Start, { type: "timeline_pos", value: nextStart }),
        cellWrite(TableId.Clip, clipId, ClipField.AssetOffsetSamples, { type: "u64", value: newOffset }),
        cellWrite(TableId.Clip, clipId, ClipField.LengthSamples, { type: "u64", value: newLen }),
      );
      if (newFadeIn !== clip.fade_in_samples) {
        writes.push(cellWrite(TableId.Clip, clipId, ClipField.FadeInSamples, { type: "u32", value: newFadeIn }));
      }
      if (newFadeOut !== clip.fade_out_samples) {
        writes.push(cellWrite(TableId.Clip, clipId, ClipField.FadeOutSamples, { type: "u32", value: newFadeOut }));
      }
    } else {
      const maxLen = Math.min(
        Math.max(1, asset.total_samples - origOffset),
        MAX_ASSET_SAMPLES,
        Math.max(1, MAX_SONG_SAMPLES - origStart),
      );
      const proposed = Math.round(target.lengthSamples ?? origLen);
      const newLen = Math.min(maxLen, Math.max(1, proposed));
      if (newLen === origLen) return;
      const newFadeOut = Math.min(clip.fade_out_samples, Math.max(0, newLen - clip.fade_in_samples));
      const newFadeIn = Math.min(clip.fade_in_samples, Math.max(0, newLen - newFadeOut));

      writes.push(cellWrite(TableId.Clip, clipId, ClipField.LengthSamples, { type: "u64", value: newLen }));
      if (newFadeOut !== clip.fade_out_samples) {
        writes.push(cellWrite(TableId.Clip, clipId, ClipField.FadeOutSamples, { type: "u32", value: newFadeOut }));
      }
      if (newFadeIn !== clip.fade_in_samples) {
        writes.push(cellWrite(TableId.Clip, clipId, ClipField.FadeInSamples, { type: "u32", value: newFadeIn }));
      }
    }

    if (writes.length > 0) await this.commit("Trim clip", writes);
  }

  /** Slides `asset_offset_samples` inside fixed clip boundaries (PRD 0013 §2.1). */
  async slipAudioClip(clipId: EntityId, newAssetOffsetSamples: number): Promise<void> {
    if (this.state.role !== "editor") return;
    const song = this.crdt.getSongState();
    const clip = song.clips[clipId];
    if (!clip || clip.deleted || clip.kind !== "audio") return;
    const asset = song.audio_assets[clip.asset_hash];
    if (!asset) return;
    const maxOffset = Math.max(0, asset.total_samples - clip.length_samples);
    const clamped = Math.min(maxOffset, Math.max(0, Math.round(newAssetOffsetSamples)));
    if (clamped === clip.asset_offset_samples) return;
    await this.commit("Slip clip", [
      cellWrite(TableId.Clip, clipId, ClipField.AssetOffsetSamples, { type: "u64", value: clamped }),
    ]);
  }

  /** Local worklet-only live audio preview while dragging clip gain (zero WS wire traffic). */
  previewClipGain(clipId: EntityId, gainDb: number): void {
    if (this.state.role !== "editor") return;
    const clamped = Math.fround(Math.min(MAX_CLIP_GAIN_DB, Math.max(MIN_GAIN_DB, gainDb)));
    this.audio.sendCommand({ kind: "set_clip_gain", clipId, gainDb: clamped });
  }

  previewClipsGain(clipIds: readonly EntityId[], gainDb: number): void {
    for (const clipId of clipIds) this.previewClipGain(clipId, gainDb);
  }

  clearClipGainPreview(clipId: EntityId): void {
    this.audio.sendCommand({ kind: "clear_clip_gain_override", clipId });
  }

  clearClipsGainPreview(clipIds: readonly EntityId[]): void {
    for (const clipId of clipIds) this.clearClipGainPreview(clipId);
  }

  async setClipGain(clipId: EntityId, gainDb: number): Promise<void> {
    await this.setClipsGain([clipId], gainDb);
  }

  /** Commits clip gain for one or more audio clips in a single atomic undo batch. */
  async setClipsGain(clipIds: readonly EntityId[], gainDb: number): Promise<void> {
    if (this.state.role !== "editor") return;
    const f = Math.fround(Math.min(MAX_CLIP_GAIN_DB, Math.max(MIN_GAIN_DB, gainDb)));
    const value = Object.is(f, -0) ? 0 : f;
    const targets: EntityId[] = [];
    const writes: CellWriteDto[] = [];
    for (const clipId of clipIds) {
      const clip = this.state.song.clips[clipId];
      if (!clip || clip.deleted || clip.kind !== "audio") continue;
      targets.push(clipId);
      if (clip.gain_db !== value) {
        writes.push(cellWrite(TableId.Clip, clipId, ClipField.GainDb, { type: "finite_f32", value }));
      }
    }
    if (writes.length === 0) {
      this.clearClipsGainPreview(targets);
      return;
    }
    const ok = await this.commitChunked("Clip gain", writes);
    if (!ok) this.clearClipsGainPreview(targets);
  }

  /** Reorders non-Master tracks in one atomic batch with automatic base-62 rebalancing. */
  async reorderTrack(trackId: EntityId, targetIndex: number): Promise<void> {
    if (this.state.role !== "editor") return;
    const song = this.crdt.getSongState();
    const track = song.tracks[trackId];
    if (!track || track.deleted || track.kind === "master") return;
    const movable = orderedTracks(song).filter((t) => t.kind !== "master");
    const updates = planReorderRanks(movable, trackId, targetIndex);
    if (updates.length === 0) return;
    await this.commit(
      "Reorder track",
      updates.map((u) => cellWrite(TableId.Track, u.id, TrackField.Rank, { type: "rank", value: u.rank })),
    );
  }

  /**
   * Reorders plugins within a track's FX chain in one atomic batch.
   * On `Midi` tracks, instruments stay strictly inside the `[Instruments]` zone before `[Effects]`.
   */
  async reorderPlugin(pluginId: EntityId, targetIndex: number): Promise<void> {
    if (this.state.role !== "editor") return;
    const song = this.crdt.getSongState();
    const plugin = song.plugins[pluginId];
    if (!plugin || plugin.deleted) return;
    const track = song.tracks[plugin.track_id];
    if (!track || track.deleted) return;

    const descriptors = this.crdt.getBuiltinPlugins();
    const isInstrument = (uri: string) =>
      descriptors.find((d) => d.uri === uri)?.category === "instrument";
    const chain = Object.values(song.plugins)
      .filter((p) => !p.deleted && p.track_id === plugin.track_id)
      .sort((a, b) => compareByRankAndId({ rank: a.slot_rank, id: a.id }, { rank: b.slot_rank, id: b.id }));

    let clampedIndex = Math.max(0, Math.min(chain.length - 1, targetIndex));
    if (track.kind === "midi") {
      const instCount = chain.filter((p) => isInstrument(p.plugin_uri)).length;
      if (isInstrument(plugin.plugin_uri)) {
        clampedIndex = Math.min(Math.max(0, instCount - 1), clampedIndex);
      } else {
        clampedIndex = Math.max(instCount, clampedIndex);
      }
    }

    const updates = planReorderRanks(
      chain.map((p) => ({ id: p.id, rank: p.slot_rank })),
      pluginId,
      clampedIndex,
    );
    if (updates.length === 0) return;
    await this.commit(
      "Reorder plugin",
      updates.map((u) => cellWrite(TableId.Plugin, u.id, PluginField.SlotRank, { type: "rank", value: u.rank })),
    );
  }

  hasClipboard(): boolean {
    return this.clipboard !== null;
  }

  /** Copies selected notes (if any) or selected clips into the internal structured clipboard. */
  copySelection(): boolean {
    const snap = this.state;
    const { song } = snap;
    if (snap.selectedAutomationIds.size > 0) {
      const copied = copyAutomationPoints(
        snap.selectedAutomationIds,
        this.automationRangeContext(),
        this.crdt.getBuiltinPlugins(),
      );
      if (copied) this.clipboard = copied;
      return copied !== null;
    }
    if (snap.selectedNoteIds.size > 0 && snap.selectedTrackId) {
      const placed = trackNotes(song, snap.selectedTrackId, this.crdt).notes.filter((p) =>
        snap.selectedNoteIds.has(p.note.id),
      );
      if (placed.length === 0) return false;
      const anchorTick = Math.min(...placed.map((p) => p.startTick));
      this.clipboard = {
        kind: "notes",
        items: placed.map((p) => ({
          relTick: p.startTick - anchorTick,
          lengthTicks: p.note.length_ticks,
          pitch: p.note.pitch,
          velocity: p.note.velocity,
        })),
      };
      return true;
    }

    const clips = this.selectedClips();
    if (clips.length === 0) return false;
    const tracks = orderedTracks(song);
    const trackIdx = (id: EntityId) => tracks.findIndex((t) => t.id === id);
    const anchorStartSample = Math.min(...clips.map((c) => clipStartSample(c, this.crdt)));
    const anchorStartTick = Math.min(...clips.map((c) => clipStartTick(c, this.crdt)));
    const anchorTrackIndex = Math.min(...clips.map((c) => Math.max(0, trackIdx(c.track_id))));
    const byClip = notesByClip(song);
    this.clipboard = {
      kind: "clips",
      items: clips.map((clip) => ({
        clip: structuredClone(clip),
        relTrackIndex: Math.max(0, trackIdx(clip.track_id)) - anchorTrackIndex,
        relStartSample: clipStartSample(clip, this.crdt) - anchorStartSample,
        relStartTick: clipStartTick(clip, this.crdt) - anchorStartTick,
        notes: clip.kind === "midi" ? (byClip.get(clip.id) ?? []).map((n) => ({ ...n })) : [],
      })),
    };
    return true;
  }

  async cutSelection(): Promise<void> {
    if (this.state.role !== "editor") return;
    if (!this.copySelection()) return;
    if (this.state.selectedAutomationIds.size > 0) await this.deleteAutomationPoints();
    else if (this.state.selectedNoteIds.size > 0) await this.noteEditor.delete();
    else await this.deleteSelectedClips();
  }

  async pasteAtPlayhead(): Promise<void> {
    if (this.state.role !== "editor" || !this.clipboard) return;
    if (this.clipboard.kind === "automation") {
      const lanes = [...this.state.automationLanes.values()].flat();
      const focused = lanes.find((lane) => lane.key === this.state.focusedAutomationLane);
      return this.pasteAutomation(undefined, focused?.previewTarget);
    }
    const song = this.crdt.getSongState();
    const playheadSample = Math.max(0, Math.round(this.transportSample));
    const playheadTick = Math.max(0, Math.round(this.crdt.sampleToTick(playheadSample)));

    if (this.clipboard.kind === "notes") {
      const trackId = this.state.selectedTrackId;
      if (!trackId || song.tracks[trackId]?.kind !== "midi" || song.tracks[trackId]?.deleted) return;
      const { low: minPitch, high: maxPitch } = pitchRangeOf(song, trackId);
      const clampPitch = (p: number) => Math.min(maxPitch, Math.max(minPitch, p));
      const items = this.clipboard.items;
      const endRelTick = Math.max(...items.map((n) => n.relTick + n.lengthTicks));
      const existingClip = trackNotes(song, trackId, this.crdt)
        .clips.filter((c) => playheadTick >= c.startTick && playheadTick < c.endTick)
        .at(-1);

      const writes: CellWriteDto[] = [];
      let clipId: EntityId;
      let contentOriginTick: number;

      if (existingClip) {
        const existingCount = (notesByClip(song).get(existingClip.clip.id) ?? []).length;
        if (existingCount + items.length > MAX_NOTES_PER_CLIP) {
          this.notify("error", "Clip is full");
          return;
        }
        clipId = existingClip.clip.id;
        contentOriginTick = existingClip.startTick - existingClip.clip.offset_ticks;
        const neededEnd = playheadTick + endRelTick;
        if (neededEnd > existingClip.endTick) {
          writes.push(
            cellWrite(TableId.Clip, clipId, ClipField.LengthTicks, {
              type: "u64",
              value: neededEnd - existingClip.startTick,
            }),
          );
        }
      } else {
        if (items.length > MAX_NOTES_PER_CLIP) {
          this.notify("error", "Clip is full");
          return;
        }
        clipId = generateUuidV7();
        contentOriginTick = playheadTick;
        writes.push(
          ...newMidiClipWrites(clipId, {
            trackId,
            name: song.tracks[trackId].name,
            startTick: playheadTick,
            lengthTicks: Math.max(ticksPerBar(song), endRelTick),
          }),
        );
      }

      const newIds: EntityId[] = [];
      for (const n of items) {
        const id = generateUuidV7();
        newIds.push(id);
        writes.push(
          noteWrite(id, {
            clip_id: clipId,
            start_tick: Math.max(0, playheadTick + n.relTick - contentOriginTick),
            length_ticks: Math.max(1, n.lengthTicks),
            pitch: clampPitch(n.pitch),
            velocity: n.velocity,
            deleted: false,
          }),
        );
      }
      await this.commitChunked("Paste notes", writes);
      this.noteEditor.select(newIds.filter((id) => this.crdt.getSongState().notes[id]));
      return;
    }

    // Paste clips
    const tracks = orderedTracks(song);
    const selIndex = Math.max(0, tracks.findIndex((t) => t.id === this.state.selectedTrackId));
    const writes: CellWriteDto[] = [];
    const newClipIds: EntityId[] = [];

    for (const item of this.clipboard.items) {
      const wantKind = item.clip.kind;
      const candidate = tracks[selIndex + item.relTrackIndex];
      const targetTrack =
        candidate?.kind === wantKind
          ? candidate
          : tracks[selIndex]?.kind === wantKind
            ? tracks[selIndex]
            : song.tracks[item.clip.track_id]?.deleted === false && song.tracks[item.clip.track_id]?.kind === wantKind
              ? song.tracks[item.clip.track_id]
              : tracks.find((t) => t.kind === wantKind);
      if (!targetTrack) continue;

      const id = generateUuidV7();
      if (item.clip.kind === "midi") {
        if (item.notes.length > MAX_NOTES_PER_CLIP) {
          this.notify("error", "Clip is full");
          continue;
        }
        const { low: minPitch, high: maxPitch } = pitchRangeOf(song, targetTrack.id);
        newClipIds.push(id);
        writes.push(
          ...newMidiClipWrites(id, {
            trackId: targetTrack.id,
            name: item.clip.name,
            startTick: playheadTick + item.relStartTick,
            mute: item.clip.mute,
            lengthTicks: item.clip.length_ticks,
            offsetTicks: item.clip.offset_ticks,
          }),
          ...item.notes.map((n) =>
            noteWrite(generateUuidV7(), {
              ...n,
              clip_id: id,
              pitch: Math.min(maxPitch, Math.max(minPitch, n.pitch)),
              deleted: false,
            }),
          ),
        );
      } else {
        newClipIds.push(id);
        const start: TimelinePosDto =
          item.clip.start.type === "ticks"
            ? { type: "ticks", value: playheadTick + item.relStartTick }
            : { type: "samples", value: Math.min(MAX_SONG_SAMPLES, playheadSample + item.relStartSample) };
        writes.push(
          ...newClipWrites(id, {
            trackId: targetTrack.id,
            name: item.clip.name,
            start,
            mute: item.clip.mute,
            assetHash: item.clip.asset_hash,
            assetOffsetSamples: item.clip.asset_offset_samples,
            lengthSamples: item.clip.length_samples,
            gainDb: item.clip.gain_db,
            fadeInSamples: item.clip.fade_in_samples,
            fadeOutSamples: item.clip.fade_out_samples,
          }),
        );
      }
    }

    if (writes.length === 0) return;
    await this.commitChunked(newClipIds.length === 1 ? "Paste clip" : "Paste clips", writes);
    const liveIds = newClipIds.filter((id) => this.crdt.getSongState().clips[id]);
    if (liveIds.length > 0) this.selectClips(liveIds);
  }

  async setClipFade(clipId: EntityId, edge: "in" | "out", samples: number): Promise<void> {
    if (this.state.role !== "editor") return;
    const clip = this.state.song.clips[clipId];
    if (!clip || clip.deleted || clip.kind !== "audio") return;
    const other = edge === "in" ? clip.fade_out_samples : clip.fade_in_samples;
    const clamped = Math.min(Math.max(0, clip.length_samples - other), Math.max(0, Math.round(samples)));
    const current = edge === "in" ? clip.fade_in_samples : clip.fade_out_samples;
    if (clamped === current) return;
    const field = edge === "in" ? ClipField.FadeInSamples : ClipField.FadeOutSamples;
    await this.commit(`Fade ${edge}`, [
      cellWrite(TableId.Clip, clipId, field, { type: "u32", value: clamped }),
    ]);
  }

  takesOf(clipId: EntityId): TakeGroup | null {
    return takeGroups(this.state.song, this.crdt).get(clipId) ?? null;
  }

  /**
   * Makes the take that `clipId` is part of the audible one, over the range of `overClipId`.
   * Whole takes are only muted and unmuted, so that clips the user has cut stay cut.
   */
  async chooseTake(clipId: EntityId, overClipId: EntityId = clipId): Promise<void> {
    const group = this.takesOf(clipId);
    const over = this.takesOf(overClipId);
    if (!group || !over || this.state.role !== "editor") return;
    if (!isWholeTakes(group)) {
      const { start, end } = over.piece;
      await this.comp(`Choose ${group.lane.name}`, [{ group, start, end, minLength: 1 }]);
      return;
    }
    const writes = group.section
      .filter((p) => p === group.piece || areAlternatives(p, group.piece))
      .map((p) => p.clip)
      .filter((c) => c.mute === (c.id === clipId))
      .map((c) => cellWrite(TableId.Clip, c.id, ClipField.Mute, { type: "bool", value: c.id !== clipId }));
    this.updateState({ selectedClipIds: new Set([clipId]) });
    if (writes.length > 0) await this.commitChunked(`Choose ${group.lane.name}`, writes);
  }

  /** Moves on to the next take of the selected clip. */
  async cycleTake(): Promise<void> {
    const [clipId] = this.state.selectedClipIds;
    const group = clipId === undefined ? null : this.takesOf(clipId);
    if (!group) return;
    const takes = alternativesOf(group);
    const next = takes[(takes.findIndex((t) => t.lane === group.lane) + 1) % takes.length];
    await this.chooseTake(next.piece.clip.id, clipId);
  }

  /**
   * Makes the takes that these clips are part of audible between two samples. Several clips are
   * takes of different parts, one after the other.
   */
  async swipeTakes(clipIds: readonly EntityId[], fromSample: number, toSample: number): Promise<void> {
    const start = Math.round(Math.min(fromSample, toSample));
    const end = Math.max(start + MIN_SWIPE_SAMPLES, Math.round(Math.max(fromSample, toSample)));
    const swipes = clipIds.flatMap((clipId) => {
      const group = this.takesOf(clipId);
      if (!group) return [];
      if (group.stack.kind === "audio") return [{ group, start, end, minLength: MIN_SWIPE_SAMPLES }];
      const at = (sample: number) => this.crdt.sampleToTick(sample);
      return [{ group, start: at(start), end: at(end), minLength: at(start + MIN_SWIPE_SAMPLES) - at(start) }];
    });
    if (swipes.length > 0) await this.comp(`Comp ${swipes[0].group.lane.name}`, swipes);
  }

  /** One batch, so that one undo takes it back; refused if it does not fit in one. */
  private async comp(
    label: string,
    swipes: readonly { group: TakeGroup; start: number; end: number; minLength: number }[],
  ): Promise<void> {
    if (this.state.role !== "editor") return;
    const { song } = this.state;
    const maxLength = (clip: ClipDto) => {
      if (clip.kind === "midi") return clip.length_ticks;
      const asset = song.audio_assets[clip.asset_hash];
      return asset ? asset.total_samples - clip.asset_offset_samples : clip.length_samples;
    };
    const writes: CellWriteDto[] = [];
    const chosenIds: EntityId[] = [];
    let added = 0;
    for (const { group, start, end, minLength } of swipes) {
      const { stack, lane } = group;
      const fragments = planSwipe(stack, lane, start, end, { crossfade: crossfadeOf(stack), minLength, maxLength });
      if (!fragments) continue;
      const planned = fragmentWrites(fragments, song, this.crdt);
      writes.push(...planned.writes);
      added += planned.added;
      const heard = fragments.filter((f) => f.lane === lane && !f.mute && f.end > start && f.start < end);
      const middle = (start + end) / 2;
      const chosen = heard.find((f) => f.start <= middle && f.end > middle) ?? heard[0];
      if (chosen) chosenIds.push(planned.idOf.get(chosen)!);
    }
    if (writes.length > MAX_WRITES_PER_BATCH) {
      this.notify("error", "Too many changes — swipe a shorter part");
      return;
    }
    if (added > 0 && Object.values(song.clips).filter((c) => !c.deleted).length + added > MAX_CLIPS) {
      this.notify("error", "Too many clips");
      return;
    }
    const committed = writes.length > 0 ? this.commit(label, writes) : null;
    const selected = chosenIds.filter((id) => this.state.song.clips[id]);
    if (selected.length > 0) this.updateState({ selectedClipIds: new Set(selected) });
    await committed;
  }

  toggleTakeLanes(trackId: EntityId): void {
    const next = new Set(this.state.takeLaneTrackIds);
    if (!next.delete(trackId)) next.add(trackId);
    this.updateState({ takeLaneTrackIds: next });
  }

  /** Mutes the given clips, or unmutes them when all are muted already (1 atomic batch). */
  async toggleClipsMute(clipIds: readonly EntityId[]): Promise<void> {
    if (this.state.role !== "editor") return;
    const clips = clipIds
      .map((id) => this.state.song.clips[id])
      .filter((c): c is ClipDto => Boolean(c && !c.deleted));
    if (clips.length === 0) return;
    const mute = clips.some((c) => !c.mute);
    const writes = clips
      .filter((c) => c.mute !== mute)
      .map((c) => cellWrite(TableId.Clip, c.id, ClipField.Mute, { type: "bool", value: mute }));
    if (writes.length > 0) await this.commitChunked(mute ? "Mute clips" : "Unmute clips", writes);
  }

  /** Mutes the selected clips, or unmutes them when all are muted already. */
  async toggleSelectedClipsMute(): Promise<void> {
    await this.toggleClipsMute([...this.state.selectedClipIds]);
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
    for (const take of this.takesOf(clip.id)?.section.map((p) => p.clip) ?? [clip]) {
      const newId = siblingId(take.id);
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

  /**
   * Imports audio and MIDI files, all at the same place. The first one that fits on `trackId` goes
   * there, every other one gets its own track. MIDI goes first: an empty song takes its tempo.
   */
  async importFiles(files: readonly File[], trackId: EntityId | null, startSample: number): Promise<void> {
    if (this.state.role !== "editor") return;
    const atTick = this.crdt.sampleToTick(startSample);
    const kind = trackId ? this.state.song.tracks[trackId]?.kind : undefined;
    const midi = files.filter(isMidiFile);
    const audio = files.filter((f) => !isMidiFile(f));
    const failures: string[] = [];
    const notices: string[] = [];
    let at = startSample;
    for (const [i, file] of midi.entries()) {
      const result = await this.importMidiFile(file, i === 0 && kind === "midi" ? trackId : null, atTick);
      if ("error" in result) failures.push(result.error);
      else notices.push(result.notice);
      // A new tempo moves the place in time, and the audio has to stay with the notes.
      if ("notice" in result && result.tookTempo) at = this.crdt.tickToSample(atTick);
    }
    for (const [i, file] of audio.entries()) {
      const error = await this.importAudioFile(file, i === 0 && kind === "audio" ? trackId : null, at);
      if (error) failures.push(error);
    }
    if (files.length > 1 && failures.length > 0) {
      this.notify("error", `${failures.length} of ${files.length} files failed — ${failures[0]}`);
    } else if (failures.length > 0) this.notify("error", `Import failed — ${failures[0]}`);
    else if (notices.length === 1) this.notify("info", notices[0]);
    else if (notices.length > 1) this.notify("info", `Imported ${files.length} files`);
  }

  private async importMidiFile(
    file: File,
    trackId: EntityId | null,
    atTick: number,
  ): Promise<{ notice: string; tookTempo: boolean } | { error: string }> {
    if (file.size > MAX_MIDI_FILE_BYTES) return { error: "MIDI file is over 4 MB" };
    let plan: MidiImportPlan;
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      plan = this.crdt.planMidiImport(bytes, {
        track_id: trackId,
        at_tick: atTick,
        file_name: withoutExtension(file.name),
        take_tempo: this.state.recordingPhase === "idle",
      });
    } catch (error) {
      return { error: error instanceof Error && error.message ? error.message : "unsupported file" };
    }
    const { writes, clipIds, trackIds } = midiImportWrites(this.crdt.getSongState(), plan);
    const batches = splitWrites(writes);
    // All are applied here at once, and sent even if one fails. History shows them as one entry.
    const groupId = batches.length > 1 ? generateUuidV7() : undefined;
    const label = `Import ${truncateUtf8(withoutExtension(file.name), MAX_NAME_BYTES)}`;
    const commits = batches.map((batch) => this.commit(label, batch, [], groupId));
    if (this.state.song.clips[clipIds[0]]) {
      this.updateState({ selectedClipIds: new Set(clipIds), selectedNoteIds: new Set() });
      this.selectTrack(trackIds[0]);
    }
    const accepted = (await Promise.all(commits)).filter(Boolean).length;
    if (accepted < batches.length) {
      return { error: accepted > 0 ? "incomplete, undo it and retry" : "edit rejected" };
    }
    return {
      notice: midiImportNotice(plan, batches.length),
      tookTempo: plan.tempos !== null,
    };
  }

  /**
   * Places a file on `trackId`, or on a new track when that is not an audio track. Resolves to
   * what went wrong, if anything did.
   */
  private async importAudioFile(file: File, trackId: EntityId | null, startSample: number): Promise<string | null> {
    let asset: AudioAssetDto;
    try {
      asset = await this.audio.importAudioFile(file);
    } catch {
      return "unsupported file";
    }
    const existing = trackId ? this.state.song.tracks[trackId] : undefined;
    const track = existing?.kind === "audio" && !existing.deleted ? null : this.buildTrack("audio");
    const name = truncateUtf8(withoutExtension(file.name), MAX_NAME_BYTES);
    const writes = newClipWrites(generateUuidV7(), {
      trackId: track?.id ?? trackId!,
      name,
      start: { type: "samples", value: startSample },
      assetHash: asset.hash,
      assetOffsetSamples: 0,
      lengthSamples: asset.total_samples,
    });
    const accepted = await this.commit(`Import ${name}`, [...(track?.writes ?? []), ...writes], [asset]);
    return accepted ? null : "edit rejected";
  }

  /** Puts a sound file on a pad of a drum machine, in place of the kit's sound. */
  async importPadSample(pluginId: EntityId, pad: number, file: File): Promise<void> {
    if (this.state.role !== "editor") return;
    let asset: AudioAssetDto;
    try {
      asset = await this.audio.importAudioFile(file, MAX_PAD_SAMPLE_FRAMES);
    } catch (error) {
      const tooLong = error instanceof AudioTooLongError;
      this.notify("error", tooLong ? "Pad samples can be 4 s at most" : "Import failed — unsupported file");
      return;
    }
    const { song } = this.state;
    if (song.plugins[pluginId]?.deleted !== false) return;
    if (padSampleBytes(song, padSampleKey(pluginId, pad), asset) > MAX_PAD_SAMPLES_BYTES) {
      this.notify("error", "Too many pad samples in this song");
      return;
    }
    const name = DRUM_PADS[pad].name;
    await this.commit(`Sample on ${name}`, [padSampleWrite(pluginId, pad, asset.hash)], [asset]);
  }

  /** Gives a pad the sound of its kit back. */
  async clearPadSample(pluginId: EntityId, pad: number): Promise<void> {
    if (!this.state.song.pad_samples[padSampleKey(pluginId, pad)]) return;
    await this.commit(`Clear ${DRUM_PADS[pad].name} sample`, [padSampleWrite(pluginId, pad, null)]);
  }

  async addPlugin(trackId: EntityId, pluginUri: string): Promise<void> {
    const { name, writes } = this.buildPlugin(trackId, pluginUri);
    await this.commit(`Add ${name}`, writes);
  }

  private trackPluginChain(song: SongStateDto, trackId: EntityId) {
    return Object.values(song.plugins)
      .filter((p) => !p.deleted && p.track_id === trackId)
      .sort((a, b) => compareByRankAndId({ rank: a.slot_rank, id: a.id }, { rank: b.slot_rank, id: b.id }));
  }

  private countLivePlugins(song: SongStateDto): number {
    let count = 0;
    for (const p of Object.values(song.plugins)) {
      if (!p.deleted) count += 1;
    }
    return count;
  }

  private planZoneInsertRank(
    song: SongStateDto,
    trackId: EntityId,
    pluginId: EntityId,
    isInstrument: boolean,
    targetIndex: number | undefined,
  ): { slotRank: string; siblingWrites: CellWriteDto[] } {
    const descriptors = this.crdt.getBuiltinPlugins();
    const uriIsInstrument = (uri: string) => descriptors.find((d) => d.uri === uri)?.category === "instrument";
    const chain = this.trackPluginChain(song, trackId);
    const track = song.tracks[trackId];

    let clampedIndex: number;
    if (track?.kind === "midi") {
      const instCount = chain.filter((p) => uriIsInstrument(p.plugin_uri)).length;
      if (isInstrument) {
        clampedIndex = targetIndex === undefined ? instCount : Math.max(0, Math.min(instCount, targetIndex));
      } else {
        clampedIndex =
          targetIndex === undefined ? chain.length : Math.max(instCount, Math.min(chain.length, targetIndex));
      }
    } else {
      clampedIndex = targetIndex === undefined ? chain.length : Math.max(0, Math.min(chain.length, targetIndex));
    }

    const { slotRank, siblingUpdates } = planInsertRank(
      chain.map((p) => ({ id: p.id, rank: p.slot_rank })),
      pluginId,
      clampedIndex,
    );
    const siblingWrites = siblingUpdates.map((u) =>
      cellWrite(TableId.Plugin, u.id, PluginField.SlotRank, { type: "rank", value: u.rank }),
    );
    return { slotRank, siblingWrites };
  }

  /**
   * Inserts a new plugin (and optional preset params) at an exact zone-clamped slot in 1 atomic ChangeBatch.
   * Selects `trackId`, opens the `FX` dock tab if closed, and focuses the new plugin.
   */
  async insertPluginAt(
    trackId: EntityId,
    pluginUri: string,
    targetIndex?: number,
    presetParams?: Readonly<Record<string, number>>,
    label?: string,
  ): Promise<EntityId | null> {
    if (this.state.role !== "editor") return null;
    const song = this.crdt.getSongState();
    const track = song.tracks[trackId];
    if (!track || track.deleted) return null;
    const desc = this.crdt.getBuiltinPlugins().find((d) => d.uri === pluginUri);
    if (!desc) return null;
    const isInstrument = desc.category === "instrument";
    if (isInstrument && track.kind !== "midi") return null;
    if (
      this.trackPluginChain(song, trackId).length >= MAX_PLUGINS_PER_TRACK ||
      this.countLivePlugins(song) >= MAX_TOTAL_PLUGINS
    ) {
      return null;
    }

    const newId = generateUuidV7();
    const { slotRank, siblingWrites } = this.planZoneInsertRank(song, trackId, newId, isInstrument, targetIndex);
    const writes: CellWriteDto[] = [
      ...siblingWrites,
      ...newPluginWrites(newId, { trackId, slotRank, uri: pluginUri }),
      ...(presetParams ? this.presetWrites(newId, desc, presetParams) : []),
    ];
    const batchLabel = label ?? `Add ${desc.name}`;
    const committed = this.commit(batchLabel, writes);
    if (this.state.song.plugins[newId]) {
      this.selectTrack(trackId);
      if (!this.state.dockOpen || this.state.dockTab !== "fx") this.showDockTab("fx");
      this.focusPlugin(newId);
    }
    const ok = await committed;
    return ok ? newId : null;
  }

  /**
   * Moves an existing `PluginInstance` to `targetTrackId` at `targetIndex` (or end of its zone) in 1 atomic ChangeBatch.
   * Preserves all `PluginParam`, `PadSample`, and `AutomationTarget::PluginParam` entries automatically.
   * Clears `sidechain_track_id` in the same batch if moving would create a self-sidechain or routing cycle.
   */
  async movePluginToTrack(pluginId: EntityId, targetTrackId: EntityId, targetIndex?: number): Promise<boolean> {
    if (this.state.role !== "editor") return false;
    const song = this.crdt.getSongState();
    const plugin = song.plugins[pluginId];
    if (!plugin || plugin.deleted) return false;
    const targetTrack = song.tracks[targetTrackId];
    if (!targetTrack || targetTrack.deleted) return false;

    const desc = this.crdt.getBuiltinPlugins().find((d) => d.uri === plugin.plugin_uri);
    const isInstrument = desc?.category === "instrument";
    if (isInstrument && targetTrack.kind !== "midi") return false;

    if (plugin.track_id === targetTrackId) {
      if (targetIndex !== undefined) {
        await this.reorderPlugin(pluginId, targetIndex);
        return true;
      }
      return false;
    }

    if (this.trackPluginChain(song, targetTrackId).length >= MAX_PLUGINS_PER_TRACK) return false;

    const { slotRank, siblingWrites } = this.planZoneInsertRank(song, targetTrackId, pluginId, isInstrument, targetIndex);
    const writes: CellWriteDto[] = [
      ...siblingWrites,
      cellWrite(TableId.Plugin, pluginId, PluginField.TrackId, { type: "entity_id", value: targetTrackId }),
      cellWrite(TableId.Plugin, pluginId, PluginField.SlotRank, { type: "rank", value: slotRank }),
    ];

    if (plugin.sidechain_track_id !== null) {
      const validSources = sidechainSources(song, targetTrackId, pluginId);
      if (!validSources.some((t) => t.id === plugin.sidechain_track_id)) {
        writes.push(
          cellWrite(TableId.Plugin, pluginId, PluginField.SidechainTrackId, { type: "opt_entity_id", value: null }),
        );
      }
    }

    const label = `Move ${desc?.name ?? "plugin"} to ${targetTrack.name}`;
    const committed = this.commit(label, writes);
    if (this.state.song.plugins[pluginId]?.track_id === targetTrackId) {
      this.selectTrack(targetTrackId);
      this.focusPlugin(pluginId);
    }
    return committed;
  }

  /**
   * Duplicates an existing `PluginInstance` (plus all non-default `PluginParam`s, `PadSample`s,
   * and safe sidechain routing) onto `targetTrackId` at `targetIndex` in 1 atomic ChangeBatch.
   */
  async copyPlugin(pluginId: EntityId, targetTrackId: EntityId, targetIndex?: number): Promise<EntityId | null> {
    if (this.state.role !== "editor") return null;
    const song = this.crdt.getSongState();
    const src = song.plugins[pluginId];
    if (!src || src.deleted) return null;
    const targetTrack = song.tracks[targetTrackId];
    if (!targetTrack || targetTrack.deleted) return null;

    const desc = this.crdt.getBuiltinPlugins().find((d) => d.uri === src.plugin_uri);
    const isInstrument = desc?.category === "instrument";
    if (isInstrument && targetTrack.kind !== "midi") return null;
    if (
      this.trackPluginChain(song, targetTrackId).length >= MAX_PLUGINS_PER_TRACK ||
      this.countLivePlugins(song) >= MAX_TOTAL_PLUGINS
    ) {
      return null;
    }

    const newId = generateUuidV7();
    const { slotRank, siblingWrites } = this.planZoneInsertRank(song, targetTrackId, newId, isInstrument, targetIndex);
    const baseWrites = newPluginWrites(newId, { trackId: targetTrackId, slotRank, uri: src.plugin_uri }).map(
      ([key, val]) =>
        key.field_id === PluginField.Bypass && src.bypass
          ? ([key, { type: "bool", value: true }] as CellWriteDto)
          : ([key, val] as CellWriteDto),
    );
    const writes: CellWriteDto[] = [...siblingWrites, ...baseWrites];

    if (src.sidechain_track_id !== null) {
      const validSources = sidechainSources(song, targetTrackId, newId);
      if (validSources.some((t) => t.id === src.sidechain_track_id)) {
        writes.push(
          cellWrite(TableId.Plugin, newId, PluginField.SidechainTrackId, {
            type: "opt_entity_id",
            value: src.sidechain_track_id,
          }),
        );
        if (src.sidechain_pre_fader) {
          writes.push(
            cellWrite(TableId.Plugin, newId, PluginField.SidechainPreFader, { type: "bool", value: true }),
          );
        }
      }
    } else if (src.sidechain_pre_fader) {
      writes.push(cellWrite(TableId.Plugin, newId, PluginField.SidechainPreFader, { type: "bool", value: true }));
    }

    const defaults = new Map(desc?.params.map((p) => [p.param_id, p.default]) ?? []);
    const paramPrefix = `${pluginId}:`;
    for (const [key, value] of Object.entries(song.plugin_params)) {
      if (!key.startsWith(paramPrefix)) continue;
      const paramId = Number(key.slice(paramPrefix.length));
      if (!Number.isInteger(paramId) || paramId < 0) continue;
      const def = defaults.get(paramId);
      if (def === undefined || Math.fround(value) !== Math.fround(def)) {
        writes.push(this.paramWrite({ kind: "plugin_param", pluginId: newId, paramId }, value));
      }
    }

    for (const [key, hash] of Object.entries(song.pad_samples)) {
      if (!key.startsWith(paramPrefix)) continue;
      const pad = Number(key.slice(paramPrefix.length));
      if (!Number.isInteger(pad) || pad < 0) continue;
      writes.push(padSampleWrite(newId, pad, hash));
    }

    if (writes.length > MAX_WRITES_PER_BATCH) return null;

    const label = `Copy ${desc?.name ?? "plugin"}`;
    const committed = this.commit(label, writes);
    if (this.state.song.plugins[newId]) {
      this.selectTrack(targetTrackId);
      this.focusPlugin(newId);
    }
    const ok = await committed;
    return ok ? newId : null;
  }

  /** Creates a new `Midi` track hosting `pluginUri` (and optional preset params) in 1 atomic ChangeBatch. */
  async createMidiTrackWithPlugin(
    pluginUri: string,
    presetParams?: Readonly<Record<string, number>>,
    presetName?: string,
  ): Promise<EntityId | null> {
    if (this.state.role !== "editor") return null;
    const song = this.crdt.getSongState();
    const desc = this.crdt.getBuiltinPlugins().find((d) => d.uri === pluginUri);
    if (!desc || desc.category !== "instrument") return null;
    const liveTracks = Object.values(song.tracks).filter((t) => !t.deleted).length;
    if (liveTracks >= MAX_TRACKS || this.countLivePlugins(song) >= MAX_TOTAL_PLUGINS) return null;

    const track = this.buildTrack({ plugin: desc, preset: presetName ?? desc.name });
    const writes = [...track.writes];
    if (presetParams && track.pluginId) {
      writes.push(...this.presetWrites(track.pluginId, desc, presetParams));
    }
    const label = presetName ? `Add ${track.name} · ${presetName}` : `Add ${track.name}`;
    const committed = this.commit(label, writes);
    if (this.state.song.tracks[track.id]) {
      this.selectTrack(track.id);
      if (!this.state.dockOpen || this.state.dockTab !== "fx") this.showDockTab("fx");
      if (track.pluginId) this.focusPlugin(track.pluginId);
    }
    const ok = await committed;
    return ok ? track.id : null;
  }

  private buildPlugin(trackId: EntityId, pluginUri: string): { id: EntityId; name: string; writes: CellWriteDto[] } {
    const descriptors = this.crdt.getBuiltinPlugins();
    const desc = descriptors.find((d) => d.uri === pluginUri);
    const isInstrument = desc?.category === "instrument";
    const chain = Object.values(this.state.song.plugins)
      .filter((p) => !p.deleted && p.track_id === trackId)
      .sort((a, b) => compareByRankAndId({ rank: a.slot_rank, id: a.id }, { rank: b.slot_rank, id: b.id }));

    const newId = generateUuidV7();
    let slotRank: string | null = null;
    const writes: CellWriteDto[] = [];

    if (isInstrument && this.state.song.tracks[trackId]?.kind === "midi") {
      // Instruments MUST precede effects on Midi tracks (ADR 0009 §2.2, PRD 0013 §2.2).
      const firstEffectIdx = chain.findIndex(
        (p) => descriptors.find((d) => d.uri === p.plugin_uri)?.category !== "instrument",
      );
      if (firstEffectIdx === 0) {
        slotRank = rankBefore(chain[0].slot_rank);
      } else if (firstEffectIdx > 0) {
        slotRank = rankBetween(chain[firstEffectIdx - 1].slot_rank, chain[firstEffectIdx].slot_rank);
      } else {
        slotRank = rankAfter(chain[chain.length - 1]?.slot_rank ?? null);
      }
      if (slotRank === null) {
        // Rebalance existing chain cleanly with the new instrument at `firstEffectIdx`.
        const placeholder = { id: newId, rank: "V" };
        const items = chain.map((p) => ({ id: p.id, rank: p.slot_rank }));
        items.push(placeholder);
        const updates = planReorderRanks(items, newId, firstEffectIdx >= 0 ? firstEffectIdx : chain.length);
        slotRank = updates.find((u) => u.id === newId)?.rank ?? "V";
        for (const u of updates) {
          if (u.id !== newId) {
            writes.push(cellWrite(TableId.Plugin, u.id, PluginField.SlotRank, { type: "rank", value: u.rank }));
          }
        }
      }
    } else {
      slotRank = rankAfter(chain[chain.length - 1]?.slot_rank ?? null);
    }

    writes.push(...newPluginWrites(newId, { trackId, slotRank, uri: pluginUri }));
    return { id: newId, name: desc?.name ?? pluginUri, writes };
  }

  async togglePluginBypass(pluginId: EntityId): Promise<void> {
    const plugin = this.state.song.plugins[pluginId];
    if (!plugin || plugin.deleted) return;
    await this.commit("Plugin bypass", [
      cellWrite(TableId.Plugin, pluginId, PluginField.Bypass, { type: "bool", value: !plugin.bypass }),
    ]);
  }

  /** What the detector of a compressor or gate listens to: `null` is its own track. */
  async setPluginSidechain(pluginId: EntityId, sourceId: EntityId | null): Promise<void> {
    const plugin = this.state.song.plugins[pluginId];
    if (!plugin || plugin.deleted || plugin.sidechain_track_id === sourceId) return;
    await this.commit("Sidechain", [
      cellWrite(TableId.Plugin, pluginId, PluginField.SidechainTrackId, { type: "opt_entity_id", value: sourceId }),
    ]);
  }

  async togglePluginSidechainTap(pluginId: EntityId): Promise<void> {
    const plugin = this.state.song.plugins[pluginId];
    if (!plugin || plugin.deleted) return;
    await this.commit("Sidechain tap", [
      cellWrite(TableId.Plugin, pluginId, PluginField.SidechainPreFader, {
        type: "bool",
        value: !plugin.sidechain_pre_fader,
      }),
    ]);
  }

  async removePlugin(pluginId: EntityId): Promise<void> {
    await this.commit("Remove plugin", [
      cellWrite(TableId.Plugin, pluginId, PluginField.Deleted, { type: "bool", value: true }),
    ]);
  }

  /** For toggles, which have no drag to preview. While its track records, the switch stays until Stop, Seek or a wrap. */
  async setPluginParam(
    pluginId: EntityId,
    paramId: number,
    value: number,
    timeMs = performance.now(),
    curve?: "linear" | "step",
  ): Promise<void> {
    const target = { kind: "plugin_param" as const, pluginId, paramId };
    if (this.liveAutomation.move(target, value, timeMs, true, curve)) {
      this.liveAutomation.release([target], timeMs);
      this.sendLiveValue(target, value);
      return;
    }
    if (this.isTargetAutomated(target)) {
      if (this.state.role === "editor") this.notify("info", "Automated — edit its curve");
      return;
    }
    await this.commit(this.describeEdits([{ target, value }]), [this.paramWrite(target, value)]);
  }

  /** The preset that a plugin has, as far as this browser knows. */
  loadedPreset(pluginId: EntityId): LoadedPreset | null {
    return this.loadedPresets.get(pluginId);
  }

  private rememberPreset(pluginId: EntityId, key: string): void {
    const before = this.loadedPresets.get(pluginId);
    this.loadedPresets.remember(pluginId, key);
    if (this.loadedPresets.get(pluginId) !== before) this.updateState({});
  }

  /**
   * Sets every parameter in one batch: those that the preset leaves out go to their defaults.
   * `key` tells apart presets that sound the same.
   */
  async applyPluginPreset(
    pluginId: EntityId,
    name: string,
    params: Readonly<Record<string, number>>,
    key?: string,
  ): Promise<void> {
    const plugin = this.state.song.plugins[pluginId];
    const descriptor = this.crdt.getBuiltinPlugins().find((d) => d.uri === plugin?.plugin_uri);
    if (!descriptor || plugin.deleted) return;
    this.focusPlugin(pluginId);
    const committed = this.commit(`Preset ${name}`, this.presetWrites(pluginId, descriptor, params));
    if (key && isPresetLoaded(this.state.song, pluginId, descriptor, params)) this.rememberPreset(pluginId, key);
    await committed;
  }

  private presetWrites(
    pluginId: EntityId,
    plugin: PluginDescriptorDto,
    params: Readonly<Record<string, number>>,
  ): CellWriteDto[] {
    return presetValues(plugin, params).map(({ paramId, value }) =>
      this.paramWrite({ kind: "plugin_param", pluginId, paramId }, value),
    );
  }

  focusPlugin(pluginId: EntityId): void {
    if (this.state.focusedPluginId === pluginId) return;
    this.updateState({ focusedPluginId: pluginId });
    if (this.state.booted) this.broadcastPresence();
  }

  /** Loads a preset where `presetTarget` says, in one batch, and puts that plugin in focus. */
  async loadPreset({ key, pluginUri, name, params }: Pick<PresetItem, "key" | "pluginUri" | "name" | "params">): Promise<void> {
    if (this.state.role !== "editor") return;
    const plugin = this.crdt.getBuiltinPlugins().find((d) => d.uri === pluginUri);
    if (!plugin) return;
    const target = presetTarget(this.state.song, this.state, plugin);
    if (target.kind === "plugin") {
      // A second click changes nothing, and makes no undo step.
      if (isPresetLoaded(this.state.song, target.pluginId, plugin, params)) {
        this.rememberPreset(target.pluginId, key);
        return this.focusPlugin(target.pluginId);
      }
      return this.applyPluginPreset(target.pluginId, name, params, key);
    }
    if (target.kind === "none") return this.notify("error", "Select a track first");

    const track = target.kind === "new_track" ? this.buildTrack({ plugin, preset: name }) : null;
    const added =
      target.kind === "add"
        ? this.buildPlugin(target.trackId, pluginUri)
        : { id: track!.pluginId!, writes: track!.writes };
    const label = `Add ${track ? track.name : plugin.name} · ${name}`;
    const committed = this.commit(label, [...added.writes, ...this.presetWrites(added.id, plugin, params)]);
    if (this.state.song.plugins[added.id]) {
      this.rememberPreset(added.id, key);
      if (track) this.selectTrack(track.id);
      this.focusPlugin(added.id);
    }
    await committed;
  }

  /** Saves the plugin's parameters under `name`, over the preset of that name if there is one. */
  async savePluginPreset(pluginId: EntityId, name: string): Promise<boolean> {
    const { plugins, plugin_params } = this.state.song;
    const plugin = this.crdt.getBuiltinPlugins().find((d) => d.uri === plugins[pluginId]?.plugin_uri);
    if (!plugin || !name.trim()) return false;
    const params = Object.fromEntries(
      plugin.params.map((p) => [p.key, plugin_params[`${pluginId}:${p.param_id}`] ?? p.default]),
    );
    const saved = await this.changePresets(async () => {
      const preset = await this.presetStore.save({
        plugin_uri: plugin.uri,
        name: truncateUtf8(name.trim(), MAX_NAME_BYTES),
        params,
      });
      this.rememberPreset(pluginId, userPresetKey(preset.id));
    });
    if (saved) this.notify("info", "Preset saved");
    return saved;
  }

  async renamePreset(id: string, name: string): Promise<void> {
    const trimmed = truncateUtf8(name.trim(), MAX_NAME_BYTES);
    if (trimmed) await this.changePresets(() => this.presetStore.rename(id, trimmed));
  }

  async deletePreset(id: string): Promise<void> {
    await this.changePresets(() => this.presetStore.remove(id));
  }

  private async changePresets(change: () => Promise<unknown>): Promise<boolean> {
    try {
      await change();
      return true;
    } catch (err) {
      this.notify("error", PRESET_PROBLEM[err instanceof PresetStoreError ? err.problem : "unavailable"]);
      return false;
    }
  }

  private async commitChunked(label: string, writes: CellWriteDto[]): Promise<boolean> {
    for (const batch of splitWrites(writes)) {
      if (!(await this.commit(label, batch))) return false;
    }
    return true;
  }

  /**
   * Applies a batch locally before returning, then waits for the server's ack.
   * Resolves to `false`, with a notice, if it was refused.
   */
  private async commit(
    label: string,
    writes: CellWriteDto[],
    assets: AudioAssetDto[] = [],
    groupId?: EntityId,
  ): Promise<boolean> {
    if (this.state.role !== "editor") return false;
    const batch: ChangeBatchDto = {
      batch_id: generateUuidV7(),
      ...(groupId && { group_id: groupId }),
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

  /** Shows a message for a few seconds, in place of the last one. */
  notify(level: Notice["level"], text: string): void {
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

  setMarkersLane(open: boolean): void {
    this.updateState({ markersLane: open });
  }

  // ─── Song Markers (PRD 0013 §2.4) ─────────────────────────────────────────

  async addMarkerAtPlayhead(name?: string, colorRgb?: number): Promise<EntityId | null> {
    const tick = this.crdt.sampleToTick(Math.max(0, Math.round(this.transportSample)));
    return this.addMarkerAtTick(tick, name, colorRgb);
  }

  async addMarkerAtTick(tick: number, name?: string, colorRgb?: number): Promise<EntityId | null> {
    if (this.state.role !== "editor") return null;
    const song = this.crdt.getSongState();
    const active = orderedMarkers(song);
    if (active.length >= MAX_MARKERS) {
      this.notify("error", `Maximum ${MAX_MARKERS} markers reached`);
      return null;
    }
    const id = generateUuidV7();
    const safeTick = clampMarkerTick(tick);
    const safeName = (name !== undefined ? sanitizeMarkerName(name) : null) ?? defaultMarkerName(song);
    const safeColor = (colorRgb ?? defaultMarkerColorRgb(song)) & 0xffffff;
    if (this.state.markersLane === false) this.updateState({ markersLane: null });
    const ok = await this.commit(
      `Add marker ${safeName}`,
      newMarkerWrites(id, { tick: safeTick, name: safeName, colorRgb: safeColor }),
    );
    return ok ? id : null;
  }

  async renameMarker(markerId: EntityId, name: string): Promise<void> {
    if (this.state.role !== "editor") return;
    const marker = this.crdt.getSongState().markers[markerId];
    if (!marker || marker.deleted) return;
    const safeName = sanitizeMarkerName(name);
    if (!safeName || safeName === marker.name) return;
    await this.commit(`Rename marker to ${safeName}`, [
      cellWrite(TableId.Marker, markerId, MarkerField.Name, { type: "str", value: safeName }),
    ]);
  }

  async recolorMarker(markerId: EntityId, colorRgb: number): Promise<void> {
    if (this.state.role !== "editor") return;
    const marker = this.crdt.getSongState().markers[markerId];
    if (!marker || marker.deleted) return;
    const safeColor = colorRgb & 0xffffff;
    if (safeColor === marker.color_rgb) return;
    await this.commit(`Recolor marker ${marker.name}`, [
      cellWrite(TableId.Marker, markerId, MarkerField.ColorRgb, { type: "u32", value: safeColor }),
    ]);
  }

  async moveMarker(markerId: EntityId, tick: number): Promise<void> {
    if (this.state.role !== "editor") return;
    const marker = this.crdt.getSongState().markers[markerId];
    if (!marker || marker.deleted) return;
    const safeTick = clampMarkerTick(tick);
    if (safeTick === marker.tick) return;
    await this.commit(`Move marker ${marker.name}`, [
      cellWrite(TableId.Marker, markerId, MarkerField.Tick, { type: "u64", value: safeTick }),
    ]);
  }

  async deleteMarker(markerId: EntityId): Promise<void> {
    if (this.state.role !== "editor") return;
    const marker = this.crdt.getSongState().markers[markerId];
    if (!marker || marker.deleted) return;
    await this.commit(`Delete marker ${marker.name}`, [
      cellWrite(TableId.Marker, markerId, MarkerField.Deleted, { type: "bool", value: true }),
    ]);
  }

  jumpToMarker(markerId: EntityId): void {
    const marker = this.crdt.getSongState().markers[markerId];
    if (!marker || marker.deleted) return;
    this.seekToSample(this.crdt.tickToSample(marker.tick));
  }

  loopMarkerSection(markerId: EntityId): void {
    const song = this.crdt.getSongState();
    const end = songEndTick(song, this.crdt);
    const range = markerSectionRangeTicks(song, markerId, end, ticksPerBar(song));
    if (!range) return;
    const startSample = this.crdt.tickToSample(range.startTick);
    const endSample = this.crdt.tickToSample(range.endTick);
    this.setLoopRange(startSample, endSample, true);
  }

  showDockTab(tab: DockTab): void {
    if (this.state.dockOpen && this.state.dockTab === tab) return;
    this.updateState({ dockOpen: true, dockTab: tab });
    if (this.state.booted) this.broadcastPresence();
  }

  toggleDockTab(tab: DockTab): void {
    if (this.state.dockOpen && this.state.dockTab === tab) {
      this.updateState({ dockOpen: false });
    } else {
      this.updateState({ dockOpen: true, dockTab: tab });
    }
    if (this.state.booted) this.broadcastPresence();
  }

  getExportSessionConfig(): { songId: string; apiBaseUrl: string; token: string } {
    return this.exportSession;
  }

  toggleRightDrawerTab(tab: RightDrawerTab): void {
    if (tab === "export" && this.state.role !== "editor") return;
    const open = !(this.state.rightDrawerOpen && this.state.rightDrawerTab === tab);
    // A minted secret is shown once, so it must not be there when the drawer comes back.
    this.updateState({ rightDrawerOpen: open, rightDrawerTab: tab, lastMintedToken: null });
    if (open && tab === "activity") {
      void this.refreshHistory();
      if (this.state.activitySubTab === "tokens") void this.refreshAgentTokens();
    }
  }

  toggleBrowser(): void {
    const browserOpen = !this.state.browserOpen;
    this.updateState({ browserOpen });
    try {
      this.storage?.setItem(BROWSER_OPEN_STORAGE_KEY, browserOpen ? "1" : "0");
    } catch {
      // Then it is closed again next time.
    }
  }

  private loadBrowserOpen(): boolean {
    try {
      return this.storage?.getItem(BROWSER_OPEN_STORAGE_KEY) === "1";
    } catch {
      return false;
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
    // The new graph clears every override, including those of a drag still in progress and of a latch.
    for (const { target, value } of this.heldParams()) this.sendParamOverrideCommand(target, value);

    const song = this.crdt.getSongState();
    const prevAutomatedKeys = this.automationIndex.automatedKeys;
    this.automationIndex = buildAutomationIndex(song, this.crdt.getBuiltinPlugins());
    // Clear cached readback values so removed/updated automation reflects immediately on next frame.
    this.lastAutomatedValues.clear();
    for (const key of prevAutomatedKeys) {
      if (!this.automationIndex.automatedKeys.has(key) && !this.isParamHeld(key)) {
        const prevTarget = this.parsePreviewTargetKey(key);
        if (prevTarget) {
          const durable = this.durableValue(prevTarget);
          if (durable !== null) this.emitPreview(prevTarget, durable);
        }
      }
    }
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
      automationLanes: this.resolveAutomationLanes(song),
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

  private parsePreviewTargetKey(key: string): PreviewTarget | null {
    const parts = key.split(":");
    if (parts[0] === "track_gain" && parts[1]) return { kind: "track_gain", trackId: parts[1] };
    if (parts[0] === "track_pan" && parts[1]) return { kind: "track_pan", trackId: parts[1] };
    if (parts[0] === "route_gain" && parts[1]) return { kind: "route_gain", routeId: parts[1] };
    if (parts[0] === "plugin_param" && parts[1] && parts[2] !== undefined) {
      return { kind: "plugin_param", pluginId: parts[1], paramId: Number(parts[2]) };
    }
    return null;
  }

  private updateState(partial: Partial<DawUiSnapshot>): void {
    // Enforce selection mutual exclusion across clips, notes, and automation points (PRD 0012 §3.2).
    const next: Partial<DawUiSnapshot> = { ...partial };
    if (next.selectedAutomationIds && next.selectedAutomationIds.size > 0) {
      if (!next.selectedClipIds) next.selectedClipIds = new Set();
      if (!next.selectedNoteIds) next.selectedNoteIds = new Set();
    } else if (
      (next.selectedClipIds && next.selectedClipIds.size > 0) ||
      (next.selectedNoteIds && next.selectedNoteIds.size > 0)
    ) {
      if (!next.selectedAutomationIds) next.selectedAutomationIds = new Set();
    }
    this.state = {
      ...this.state,
      ...next,
      version: this.state.version + 1,
    };
    for (const cb of this.listeners) cb();
  }
}
