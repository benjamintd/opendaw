/**
 * Frozen decoupling port interfaces (ADR 0007 §2.5).
 *
 * Owned by Chunk 7b; implemented by Chunk 7a (`AudioEnginePort`), Chunk 7b (`SyncClientPort`),
 * and Wave 4 WASM bridge (`CrdtEnginePort`).
 */

import type {
  ActorId,
  AgentTokenSummaryDto,
  AssetHash,
  AudioAssetDto,
  AudioCommand,
  AudioQuantizePlan,
  AudioQuantizeRequest,
  BatchAckDto,
  ChangeBatchDto,
  CompileDiagnosticDto,
  ConnectionStatus,
  DeltaDto,
  EntityId,
  GroovePreviewDto,
  HistoryEntryDto,
  LivePeaksPacket,
  LivePreviewDto,
  MidiExportScope,
  MidiImportPlan,
  MidiImportRequest,
  OnsetAnalysis,
  PackProgress,
  PeerStateDto,
  PluginDescriptorDto,
  PresenceDto,
  RecordingFinalizedEvent,
  Role,
  SongStateDto,
  SpectrumTapReader,
  TelemetryView,
} from "./types";

/** A few notes on a track of a song of their own, which is not the user's (PRD 0024 §3). */
export interface AuditionRequest {
  song: SongStateDto;
  trackId: EntityId;
  lengthSamples: number;
}

/** A file has more audio than its place in the song allows. */
export class AudioTooLongError extends Error {}

export interface AudioEnginePort {
  init(cfg: { songId: string; apiBaseUrl: string; getAuthToken: () => string }): Promise<{
    sampleRateHz: number;
    crossOriginIsolated: boolean;
    hasPerfTimer: boolean;
  }>;
  resume(): Promise<void>;
  setDevices(cfg: { inputDeviceId?: string; outputDeviceId?: string }): Promise<void>;
  openInputStream(deviceId?: string): Promise<void>;
  closeInputStream(): void;
  syncSongAssets(assets: AudioAssetDto[]): void;
  getAssetPeaks(peaksHash: AssetHash): Promise<Int16Array | null>;
  onAssetHydrationChange(cb: (unhydratedHashes: ReadonlySet<AssetHash>) => void): () => void;
  /** Loading of the sample packs in use, together. Silent while no track plays one. */
  onPackProgress(cb: (progress: PackProgress) => void): () => void;
  /** Rejects with `AudioTooLongError`, before the upload, when it has more than `maxFrames` at 48 kHz. */
  importAudioFile(file: File, maxFrames?: number): Promise<AudioAssetDto>;
  applyCompiledGraph(binaryGraph: Uint8Array, writeSeq: number): void;
  sendCommand(cmd: AudioCommand): void;
  readTelemetry(out: TelemetryView): void; // Atomics.exchange(..., 0) on peak words
  /**
   * The song position that was *heard* at `timeMs`, on the clock of `Event.timeStamp`: the
   * output latency is taken off (ADR 0009 §2.5). Not rounded to a quantum. Past the end of a
   * loop it keeps counting instead of going back.
   */
  heardSampleAt(timeMs: number): number;
  runLoopbackCalibration(): Promise<
    | { ok: true; rtlSamples: number; snrRatio: number }
    | { ok: false; reason: string }
  >;
  /**
   * Reports the pitch of the armed input until the returned function is called; `null` means
   * silence or no clear pitch. The tuner costs nothing while nobody listens.
   */
  listenToTuner(cb: (hz: number | null) => void): () => void;
  /**
   * Renders the request apart from the engine and plays the result beside it, in place of the
   * one before. Nothing sounds if it fails, or if `stopAudition` comes first.
   */
  audition(request: AuditionRequest): void;
  stopAudition(): void;
  /** Lock-free reader for the active plugin analysis tap (PRD 0022), or `null` before `init()`. */
  getSpectrumTapReader(): SpectrumTapReader | null;
  /** Reads part of an asset in the background and finds its transients. */
  analyzeOnsets(
    range: { asset: AudioAssetDto; startSample: number; lengthSamples: number },
    onProgress: (percent: number) => void,
  ): OnsetAnalysis;
  onLiveRecordingPeaks(cb: (peaks: LivePeaksPacket) => void): () => void;
  onRecordingFinalized(cb: (ev: RecordingFinalizedEvent) => void): () => void;
}

export interface CrdtEnginePort {
  getBuiltinPlugins(): readonly PluginDescriptorDto[];
  getSongState(): SongStateDto;
  tickToSample(tick: number): number;
  sampleToTick(sample: number): number;
  mergeDelta(delta: DeltaDto): void;
  /** The same `batch_id` with a new HLC replaces the earlier application (re-stamped retry). */
  applyLocalBatch(batch: ChangeBatchDto): void;
  /**
   * Rolls back a permanently rejected local batch. Returns `false` if it is unknown or
   * already acknowledged.
   */
  discardLocalBatch(batchId: EntityId): boolean;
  /**
   * Marks a local batch as accepted by the server, after any re-stamp of it has been applied.
   * Returns `false` if it is unknown. Only the newest 500 unacknowledged batches are kept.
   */
  ackLocalBatch(batchId: EntityId): boolean;
  buildSelectiveUndo(): ChangeBatchDto | null;
  buildSelectiveRedo(): ChangeBatchDto | null;
  canUndo(): boolean;
  canRedo(): boolean;
  /** Plans what `daw quantize --mode slice` would do, and changes nothing. */
  planAudioQuantize(request: AudioQuantizeRequest): AudioQuantizePlan;
  /** Plans what `daw import` would do with a MIDI file, and changes nothing. Throws an error for users. */
  planMidiImport(file: Uint8Array, request: MidiImportRequest): MidiImportPlan;
  /** The file that `daw export-midi` would write. Throws if nothing in the scope plays. */
  exportMidi(scope: MidiExportScope): Uint8Array;
  /**
   * Start in its clip and velocity of each note of a track as its groove plays it: what the compiler and
   * `daw groove commit` use. Muted clips are included. `null` if the track has no groove.
   */
  groovedNotes(
    trackId: EntityId,
    preview: GroovePreviewDto | null,
  ): Readonly<Record<EntityId, readonly [startTick: number, velocity: number]>> | null;
  compileGraph(opts: { lowLatencyArmedTrackId: EntityId | null; groovePreview?: GroovePreviewDto | null }): {
    binaryGraph: Uint8Array;
    trackSlotById: ReadonlyMap<EntityId, number>;
    diagnostics: CompileDiagnosticDto[];
  };
}

export interface SyncClientPort {
  connect(songId: string, token: string): Promise<void>;
  disconnect(): void;
  getConnectionStatus(): ConnectionStatus;
  getRole(): Role;
  getAssignedActorId(): ActorId | null;
  getSongState(): SongStateDto;
  getDiagnostics(): CompileDiagnosticDto[];
  applyBatch(batch: ChangeBatchDto): Promise<BatchAckDto>;
  revertBatch(targetBatchId: EntityId, label?: string): Promise<BatchAckDto>; // Internally mints/caches new_batch_id
  undo(): Promise<BatchAckDto | null>;
  redo(): Promise<BatchAckDto | null>;
  canUndo(): boolean;
  canRedo(): boolean;
  fetchHistory(limit?: number): Promise<HistoryEntryDto[]>;
  listAgentTokens(): Promise<AgentTokenSummaryDto[]>;
  createAgentToken(
    label: string,
    role: Role,
  ): Promise<{ tokenId: EntityId; secretToken: string }>;
  revokeAgentToken(tokenId: EntityId): Promise<void>;
  sendPresence(presence: PresenceDto): void;
  sendLivePreview(preview: LivePreviewDto): void;
  onStateChange(cb: () => void): () => void;
  onStatusChange(cb: (status: ConnectionStatus) => void): () => void;
  onPresenceChange(cb: (peers: PeerStateDto[]) => void): () => void;
  onLivePreview(cb: (peerId: ActorId, preview: LivePreviewDto) => void): () => void;
}
