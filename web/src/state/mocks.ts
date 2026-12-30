/**
 * Deterministic engine and sync adapters for the demo boot and unit tests.
 */

import {
  ASSET_CHUNK_SAMPLES,
  AudioTooLongError,
  CANONICAL_SAMPLE_RATE_HZ,
  type ActorId,
  type AgentTokenSummaryDto,
  type AssetHash,
  type AudioAssetDto,
  type AudioCommand,
  type AudioEnginePort,
  type AuditionRequest,
  type BatchAckDto,
  type ChangeBatchDto,
  type CompileDiagnosticDto,
  type ConnectionStatus,
  type CrdtEnginePort,
  type EntityId,
  type HistoryEntryDto,
  type LivePeaksPacket,
  type PackProgress,
  type LivePreviewDto,
  type OnsetAnalysis,
  type PeerStateDto,
  type PresenceDto,
  type RecordingFinalizedEvent,
  type Role,
  type SongStateDto,
  type SpectrumTapReader,
  type SyncClientPort,
  type TelemetryView,
} from "../contracts";
import { placePasses, type TakeLoop } from "../audio/shared/takeMath";
import { generateUuidV7 } from "./id";
import { MockCrdtEngine } from "./mockCrdtEngine";

const MOCK_HIT_BINS = 94;
const MOCK_HIT_SAMPLES = MOCK_HIT_BINS * 256;

function fakeAsset(totalSamples: number, channels: number): AudioAssetDto {
  const hash = () => Array.from({ length: 2 }, () => generateUuidV7().replace(/-/g, "")).join("");
  return {
    hash: hash(),
    sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
    channels,
    total_samples: totalSamples,
    chunk_hashes: Array.from({ length: Math.ceil(totalSamples / ASSET_CHUNK_SAMPLES) }, hash),
    peaks_hash: hash(),
    codec: "pcm_f32_le",
  };
}

export interface MockAudioEngineOptions {
  sampleRateHz?: number;
  hasPerfTimer?: boolean;
  quantumUsMax?: number;
  calibrationResult?:
    | { ok: true; rtlSamples: number; snrRatio: number }
    | { ok: false; reason: string };
}

/**
 * Deterministic mock `AudioEnginePort` for Wave 2 UI + tests.
 */
export class MockAudioEngine implements AudioEnginePort {
  readonly commands: AudioCommand[] = [];
  readonly appliedGraphs: Array<{ byteLength: number; writeSeq: number }> = [];
  initCalled = false;
  inputStreamOpen = false;
  lastInputDeviceId: string | undefined = undefined;
  syncedAssetHashes: AssetHash[] = [];

  private sampleRateHz: number;
  private hasPerfTimer: boolean;
  private quantumUsMax: number;
  private activeGraphSeq = 0;
  private transportSample = 0;
  private playbackClock = 0;
  private isPlaying = false;
  private captureState: 0 | 1 | 2 | 3 = 0;
  private xrunCount = 0;
  private nanGuardFaults = 0;
  private captureOverrunCount = 0;
  private loopEnabled = false;
  private loopStartSample = 0;
  private loopEndSample = 384_000;
  private calibrationResult:
    | { ok: true; rtlSamples: number; snrRatio: number }
    | { ok: false; reason: string };

  private hydrationListeners = new Set<(unhydrated: ReadonlySet<AssetHash>) => void>();
  private tunerListeners = new Set<(hz: number | null) => void>();
  private livePeaksListeners = new Set<(peaks: LivePeaksPacket) => void>();
  private recordingFinalizedListeners = new Set<(ev: RecordingFinalizedEvent) => void>();
  private peaksCache = new Map<AssetHash, Int16Array>();
  private channelsByPeaksHash = new Map<AssetHash, number>();
  private lastReadMs: number | null = null;
  private armedTrackId: EntityId | null = null;
  private recordStartSample = 0;
  private livePeaksEndSample = 0;
  private sessionId = 0;
  private recordsNotes = false;
  /** The loop of the running take, and how far the take is past its first wrap. */
  private takeLoop: TakeLoop | null = null;
  private wrappedSamples = 0;
  private spectrumCap = 4_096;
  private spectrumPreL = new Float32Array(4_096);
  private spectrumPreR = new Float32Array(4_096);
  private spectrumPostL = new Float32Array(4_096);
  private spectrumPostR = new Float32Array(4_096);
  private spectrumWritePos = 0;
  private spectrumOriginPos = 0;
  private spectrumEpoch = 0;
  private spectrumHasPre = false;
  analysisTap: { pluginId: EntityId | null; capturePre: boolean } = { pluginId: null, capturePre: false };

  constructor(opts: MockAudioEngineOptions = {}) {
    this.sampleRateHz = opts.sampleRateHz ?? CANONICAL_SAMPLE_RATE_HZ;
    this.hasPerfTimer = opts.hasPerfTimer ?? true;
    this.quantumUsMax = opts.quantumUsMax ?? (this.hasPerfTimer ? 820 : -1);
    this.calibrationResult = opts.calibrationResult ?? {
      ok: true,
      rtlSamples: 432,
      snrRatio: 18.4,
    };
  }

  async init(_cfg: {
    songId: string;
    apiBaseUrl: string;
    getAuthToken: () => string;
  }): Promise<{ sampleRateHz: number; crossOriginIsolated: boolean; hasPerfTimer: boolean }> {
    this.initCalled = true;
    return {
      sampleRateHz: this.sampleRateHz,
      crossOriginIsolated: true,
      hasPerfTimer: this.hasPerfTimer,
    };
  }

  async resume(): Promise<void> {}

  async setDevices(_cfg: { inputDeviceId?: string; outputDeviceId?: string }): Promise<void> {}

  async openInputStream(deviceId?: string): Promise<void> {
    this.inputStreamOpen = true;
    this.lastInputDeviceId = deviceId;
  }

  closeInputStream(): void {
    this.inputStreamOpen = false;
  }

  syncSongAssets(assets: AudioAssetDto[]): void {
    this.syncedAssetHashes = assets.map((a) => a.hash);
    for (const asset of assets) this.channelsByPeaksHash.set(asset.peaks_hash, asset.channels);
  }

  async getAssetPeaks(peaksHash: AssetHash): Promise<Int16Array | null> {
    let cached = this.peaksCache.get(peaksHash);
    if (!cached) {
      // A decaying hit on every beat, so that the demo looks like music.
      const binCount = 1500; // of 256 samples
      const channels = this.channelsByPeaksHash.get(peaksHash) ?? 1;
      cached = new Int16Array(binCount * channels * 2);
      const seed = parseInt(peaksHash.slice(0, 4), 16) || 1;
      for (let i = 0; i < cached.length; i += 2) {
        const bin = Math.floor(i / (channels * 2));
        const beatEnv = Math.exp(-((bin % MOCK_HIT_BINS) / 28));
        const wave = 0.05 + 0.85 * beatEnv * Math.abs(Math.sin(bin * 0.13 + seed));
        cached[i] = Math.round(wave * -28000);
        cached[i + 1] = Math.round(wave * 28000);
      }
      this.peaksCache.set(peaksHash, cached);
    }
    return cached;
  }

  onAssetHydrationChange(cb: (unhydratedHashes: ReadonlySet<AssetHash>) => void): () => void {
    this.hydrationListeners.add(cb);
    return () => {
      this.hydrationListeners.delete(cb);
    };
  }

  emitHydrationChange(unhydrated: ReadonlySet<AssetHash>): void {
    for (const cb of this.hydrationListeners) cb(unhydrated);
  }

  /** Length of the next imported file. */
  importFrames = 192_000;

  private packListeners = new Set<(progress: PackProgress) => void>();
  onPackProgress(cb: (progress: PackProgress) => void): () => void {
    this.packListeners.add(cb);
    return () => {
      this.packListeners.delete(cb);
    };
  }

  emitPackProgress(progress: PackProgress): void {
    for (const cb of this.packListeners) cb(progress);
  }

  async importAudioFile(_file: File, maxFrames = Infinity): Promise<AudioAssetDto> {
    if (this.importFrames > maxFrames) throw new AudioTooLongError();
    return fakeAsset(this.importFrames, 2);
  }

  readonly auditions: AuditionRequest[] = [];
  /** The one that would be heard now. */
  sounding: AuditionRequest | null = null;

  audition(request: AuditionRequest): void {
    this.auditions.push(request);
    this.sounding = request;
  }

  stopAudition(): void {
    this.sounding = null;
  }

  applyCompiledGraph(binaryGraph: Uint8Array, writeSeq: number): void {
    this.appliedGraphs.push({ byteLength: binaryGraph.byteLength, writeSeq });
    this.activeGraphSeq = writeSeq;
  }

  sendCommand(cmd: AudioCommand): void {
    this.commands.push(cmd);
    switch (cmd.kind) {
      case "play":
        this.isPlaying = true;
        this.wrappedSamples = 0;
        break;
      case "stop":
        this.isPlaying = false;
        this.captureState = 0;
        break;
      case "arm_track":
        this.armedTrackId = cmd.trackId;
        break;
      case "seek":
        this.transportSample = cmd.sample;
        this.wrappedSamples = 0;
        break;
      case "set_loop":
        this.loopEnabled = cmd.enabled;
        this.loopStartSample = cmd.startSample;
        this.loopEndSample = cmd.endSample;
        if (this.captureState === 0) this.wrappedSamples = 0;
        break;
      case "start_record":
        this.beginLoopTake(cmd.punchInSample);
        this.isPlaying = true;
        this.sessionId += 1;
        this.captureState = cmd.countInSamples > 0 ? 1 : 2;
        this.transportSample = cmd.punchInSample - cmd.countInSamples;
        this.recordStartSample = cmd.punchInSample;
        this.livePeaksEndSample = cmd.punchInSample;
        break;
      case "start_note_record":
        this.beginLoopTake(cmd.punchInSample);
        this.isPlaying = true;
        this.recordsNotes = true;
        this.captureState = cmd.countInSamples > 0 ? 1 : 2;
        this.transportSample = cmd.punchInSample - cmd.countInSamples;
        this.recordStartSample = cmd.punchInSample;
        break;
      case "stop_record":
        if (this.recordsNotes) {
          this.recordsNotes = false;
          this.isPlaying = false;
          this.captureState = 0;
          this.wrappedSamples = 0;
        } else this.finishTake();
        break;
      case "set_analysis_tap":
        this.analysisTap = { pluginId: cmd.pluginId, capturePre: cmd.pluginId !== null && cmd.capturePre };
        this.spectrumOriginPos = this.spectrumWritePos;
        this.spectrumHasPre = false;
        this.spectrumEpoch += 1;
        break;
      default:
        break;
    }
  }

  private beginLoopTake(punchInSample: number): void {
    const loops = this.loopEnabled && punchInSample < this.loopEndSample;
    this.takeLoop = loops ? { startSample: this.loopStartSample, endSample: this.loopEndSample } : null;
    this.wrappedSamples = 0;
  }

  /** No latency, and the clock stands still between telemetry reads. */
  heardSampleAt(timeMs: number): number {
    const sinceReadMs = this.isPlaying ? timeMs - (this.lastReadMs ?? timeMs) : 0;
    return this.transportSample + this.wrappedSamples + sinceReadMs * (CANONICAL_SAMPLE_RATE_HZ / 1000);
  }

  readTelemetry(out: TelemetryView): void {
    const nowMs = performance.now();
    const elapsedMs = Math.min(100, nowMs - (this.lastReadMs ?? nowMs));
    this.lastReadMs = nowMs;
    if (this.isPlaying) {
      const advance = Math.round(elapsedMs * (CANONICAL_SAMPLE_RATE_HZ / 1000));
      this.transportSample += advance;
      this.playbackClock += advance;
      if (this.captureState === 1 && this.transportSample >= this.recordStartSample) this.captureState = 2;
      if (this.captureState === 2 && !this.recordsNotes) this.emitCapturedPeaks();
      while (this.takeLoop && this.captureState !== 0 && this.transportSample >= this.takeLoop.endSample) {
        const loopSamples = this.takeLoop.endSample - this.takeLoop.startSample;
        this.transportSample -= loopSamples;
        this.wrappedSamples += loopSamples;
        this.livePeaksEndSample = this.takeLoop.startSample;
      }
      if (
        this.loopEnabled &&
        this.captureState === 0 &&
        this.loopEndSample > this.loopStartSample &&
        this.transportSample >= this.loopEndSample
      ) {
        this.wrappedSamples += this.transportSample - this.loopStartSample;
        this.transportSample = this.loopStartSample;
      }
    }

    out.transportSample = this.transportSample;
    out.playbackClock = this.playbackClock;
    out.isPlaying = this.isPlaying;
    out.captureState = this.captureState;
    out.quantumUsMax = this.quantumUsMax;
    out.activeGraphSeq = this.activeGraphSeq;
    out.xrunCount = this.xrunCount;
    out.nanGuardFaults = this.nanGuardFaults;
    out.captureOverrunCount = this.captureOverrunCount;

    if (this.inputStreamOpen) {
      const level = Math.round((0.18 + 0.14 * Math.abs(Math.sin(Date.now() * 0.006))) * 1_000_000);
      out.inputPeaksFixed[0] = level;
      out.inputPeaksFixed[1] = level;
    } else {
      out.inputPeaksFixed[0] = 0;
      out.inputPeaksFixed[1] = 0;
    }

    for (let i = 0; i < 128; i += 1) {
      if (this.isPlaying && i < 10) {
        const osc = 0.25 + 0.35 * Math.abs(Math.sin(this.playbackClock * 0.0001 + i));
        out.trackPeaksFixed[i] = Math.round(osc * 1_000_000);
      } else {
        out.trackPeaksFixed[i] = 0;
      }
    }
  }

  private emitCapturedPeaks(): void {
    const binCount = Math.floor((this.transportSample - this.livePeaksEndSample) / 256);
    if (binCount <= 0) return;
    const bins = new Int16Array(binCount * 2);
    for (let i = 0; i < binCount; i += 1) {
      const bin = this.livePeaksEndSample / 256 + i;
      const amp = Math.round(16000 * (0.3 + 0.7 * Math.abs(Math.sin(bin * 0.05) * Math.sin(bin * 0.71))));
      bins[i * 2] = -amp;
      bins[i * 2 + 1] = amp;
    }
    const startSample = this.livePeaksEndSample;
    this.livePeaksEndSample += binCount * 256;
    this.emitLiveRecordingPeaks({ sessionId: this.sessionId, startSample, samplesPerBin: 256, channels: 1, bins });
  }

  private finishTake(): void {
    const captureEnd = this.captureState === 2 ? this.transportSample + this.wrappedSamples : 0;
    const totalSamples = Math.max(0, captureEnd - this.recordStartSample);
    const punchIn = this.recordStartSample;
    const { passes, dropped } = placePasses(
      { captureStart: punchIn, punchIn, captureEnd, rtlSamples: 0, totalSamples },
      this.takeLoop,
    );
    const last = passes.at(-1);
    this.captureState = 0;
    this.wrappedSamples = 0;
    this.isPlaying = false;
    const trackId = this.armedTrackId;
    const ev: RecordingFinalizedEvent =
      last && trackId
        ? {
            status: "ready",
            asset: fakeAsset(totalSamples, 1),
            trackId,
            ...last,
            overrunCount: 0,
            ...(passes.length > 1 ? { passes, droppedPasses: dropped } : {}),
          }
        : { status: "discarded", reason: "aborted" };
    // The real engine drains the tail and uploads before it reports.
    setTimeout(() => this.emitRecordingFinalized(ev), 200);
  }

  async runLoopbackCalibration(): Promise<
    { ok: true; rtlSamples: number; snrRatio: number } | { ok: false; reason: string }
  > {
    return this.calibrationResult;
  }

  listenToTuner(cb: (hz: number | null) => void): () => void {
    this.tunerListeners.add(cb);
    return () => {
      this.tunerListeners.delete(cb);
    };
  }

  getSpectrumTapReader(): SpectrumTapReader | null {
    if (!this.initCalled) return null;
    const mask = this.spectrumCap - 1;
    const readPlane = (srcL: Float32Array, srcR: Float32Array, out: Float32Array): number => {
      const available = Math.max(0, Math.min(this.spectrumCap, this.spectrumWritePos - this.spectrumOriginPos));
      const valid = Math.min(out.length, available);
      const pad = out.length - valid;
      for (let i = 0; i < pad; i++) out[i] = 0;
      const from = this.spectrumWritePos - valid;
      for (let i = 0; i < valid; i++) {
        const idx = (from + i) & mask;
        out[pad + i] = 0.5 * (srcL[idx] + srcR[idx]);
      }
      return valid;
    };
    return {
      sampleRateHz: this.sampleRateHz,
      writePos: () => this.spectrumWritePos,
      epoch: () => this.spectrumEpoch,
      hasPre: () => this.spectrumHasPre,
      readMono: (stage, out) => {
        if (stage === "pre" && !this.spectrumHasPre) {
          out.fill(0);
          return 0;
        }
        return stage === "pre"
          ? readPlane(this.spectrumPreL, this.spectrumPreR, out)
          : readPlane(this.spectrumPostL, this.spectrumPostR, out);
      },
      readStereo: (stage, outL, outR) => {
        if (stage === "pre" && !this.spectrumHasPre) {
          outL.fill(0);
          outR.fill(0);
          return 0;
        }
        const srcL = stage === "pre" ? this.spectrumPreL : this.spectrumPostL;
        const srcR = stage === "pre" ? this.spectrumPreR : this.spectrumPostR;
        const n = Math.min(outL.length, outR.length);
        const available = Math.max(0, Math.min(this.spectrumCap, this.spectrumWritePos - this.spectrumOriginPos));
        const valid = Math.min(n, available);
        const pad = n - valid;
        for (let i = 0; i < pad; i++) {
          outL[i] = 0;
          outR[i] = 0;
        }
        const from = this.spectrumWritePos - valid;
        for (let i = 0; i < valid; i++) {
          const idx = (from + i) & mask;
          outL[pad + i] = srcL[idx];
          outR[pad + i] = srcR[idx];
        }
        return valid;
      },
    };
  }

  /** Test helper: injects stereo post (and optional pre) samples into the mock analysis tap ring. */
  pushSpectrumSamples(postL: Float32Array, postR: Float32Array = postL, preL?: Float32Array, preR?: Float32Array): void {
    const mask = this.spectrumCap - 1;
    const len = Math.min(postL.length, postR.length);
    const hasPre = preL !== undefined;
    const pR = preR ?? preL;
    for (let i = 0; i < len; i++) {
      const idx = (this.spectrumWritePos + i) & mask;
      this.spectrumPostL[idx] = postL[i];
      this.spectrumPostR[idx] = postR[i];
      if (hasPre && preL && pR) {
        this.spectrumPreL[idx] = preL[i];
        this.spectrumPreR[idx] = pR[i];
      }
    }
    this.spectrumHasPre = hasPre;
    this.spectrumWritePos += len;
  }

  /** Analyses that were not closed. */
  openAnalyses = 0;
  /** What the next analyses fail with. */
  analysisError: string | null = null;

  /** One onset at each hit of the peaks that `getAssetPeaks` makes up. */
  analyzeOnsets(
    { asset, startSample, lengthSamples }: { asset: AudioAssetDto; startSample: number; lengthSamples: number },
    onProgress: (percent: number) => void,
  ): OnsetAnalysis {
    const error = this.analysisError;
    this.openAnalyses += 1;
    const end = Math.min(asset.total_samples, startSample + lengthSamples);
    const offsets: number[] = [];
    for (let at = Math.ceil(startSample / MOCK_HIT_SAMPLES) * MOCK_HIT_SAMPLES; at < end; at += MOCK_HIT_SAMPLES) {
      offsets.push(at - startSample);
    }
    return {
      onsets: async (threshold) => {
        await Promise.resolve();
        if (error) throw new Error(error);
        onProgress(100);
        // A higher threshold leaves out the weaker hits: here, every other one.
        return { offsets: offsets.filter((_, i) => threshold < 0.5 || i % 2 === 0), firstAudibleSample: 0 };
      },
      close: () => {
        this.openAnalyses -= 1;
      },
    };
  }

  get tunerListening(): boolean {
    return this.tunerListeners.size > 0;
  }

  emitTunerPitch(hz: number | null): void {
    for (const cb of this.tunerListeners) cb(hz);
  }

  onLiveRecordingPeaks(cb: (peaks: LivePeaksPacket) => void): () => void {
    this.livePeaksListeners.add(cb);
    return () => {
      this.livePeaksListeners.delete(cb);
    };
  }

  onRecordingFinalized(cb: (ev: RecordingFinalizedEvent) => void): () => void {
    this.recordingFinalizedListeners.add(cb);
    return () => {
      this.recordingFinalizedListeners.delete(cb);
    };
  }

  emitLiveRecordingPeaks(packet: LivePeaksPacket): void {
    for (const cb of this.livePeaksListeners) cb(packet);
  }

  emitRecordingFinalized(ev: RecordingFinalizedEvent): void {
    for (const cb of this.recordingFinalizedListeners) cb(ev);
  }
}

export interface MockSyncClientOptions {
  crdt: CrdtEnginePort;
  role?: Role;
  actorId?: ActorId;
  initialHistory?: HistoryEntryDto[];
  initialTokens?: AgentTokenSummaryDto[];
  initialPeers?: PeerStateDto[];
  shouldRejectBatch?: boolean;
}

/**
 * Local in-memory `SyncClientPort` for offline demo boot & component tests.
 */
export class MockSyncClient implements SyncClientPort {
  readonly appliedBatches: ChangeBatchDto[] = [];
  readonly livePreviewsSent: LivePreviewDto[] = [];
  readonly revertedBatchIds: EntityId[] = [];
  readonly presenceSent: PresenceDto[] = [];
  fetchHistoryCalls = 0;

  private readonly crdt: CrdtEnginePort;
  private role: Role;
  private actorId: ActorId;
  private status: ConnectionStatus = "synced";
  private seq = 1;
  private lastWallMs = 0;
  private hlcCounter = 0;
  private history: HistoryEntryDto[];
  private tokens: AgentTokenSummaryDto[];
  private peers: PeerStateDto[];
  private shouldRejectBatch: boolean;

  private stateListeners = new Set<() => void>();
  private statusListeners = new Set<(status: ConnectionStatus) => void>();
  private presenceListeners = new Set<(peers: PeerStateDto[]) => void>();
  private previewListeners = new Set<(peerId: ActorId, preview: LivePreviewDto) => void>();
  private deltaSeqListeners = new Set<(toSeq: number) => void>();

  constructor(opts: MockSyncClientOptions) {
    this.crdt = opts.crdt;
    this.role = opts.role ?? "editor";
    this.actorId = opts.actorId ?? "01940000-0000-4000-8000-0000000000aa";
    this.shouldRejectBatch = opts.shouldRejectBatch ?? false;
    this.history = opts.initialHistory ?? [];
    this.tokens = opts.initialTokens ?? [
      {
        token_id: "01940000-0000-7000-8000-000000008001",
        label: "Mix Assistant",
        role: "editor",
        created_at_ms: Date.now() - 600_000,
        revoked_at_ms: null,
      },
    ];
    this.peers = opts.initialPeers ?? [
      {
        actor_id: this.actorId,
        actor_kind: "human",
        display_name: "You",
        role: this.role,
      },
      {
        actor_id: "01940000-0000-4000-8000-0000000000bb",
        actor_kind: "agent",
        display_name: "MixBot",
        role: "editor",
      },
    ];
  }

  onDeltaSeq(cb: (toSeq: number) => void): () => void {
    this.deltaSeqListeners.add(cb);
    return () => {
      this.deltaSeqListeners.delete(cb);
    };
  }

  emitIncomingDeltaSeq(toSeq: number): void {
    this.seq = Math.max(this.seq, toSeq);
    for (const cb of this.deltaSeqListeners) cb(toSeq);
    for (const cb of this.stateListeners) cb();
  }

  emitRemoteLivePreview(peerId: ActorId, preview: LivePreviewDto): void {
    for (const cb of this.previewListeners) cb(peerId, preview);
  }

  emitPeers(peers: PeerStateDto[]): void {
    this.peers = peers;
    for (const cb of this.presenceListeners) cb([...peers]);
  }

  async connect(_songId: string, _token: string): Promise<void> {
    this.status = "synced";
    for (const cb of this.statusListeners) cb(this.status);
    for (const cb of this.presenceListeners) cb([...this.peers]);
  }

  disconnect(): void {
    this.status = "offline";
    for (const cb of this.statusListeners) cb(this.status);
  }

  getConnectionStatus(): ConnectionStatus {
    return this.status;
  }

  getRole(): Role {
    return this.role;
  }

  getAssignedActorId(): ActorId | null {
    return this.actorId;
  }

  getSongState(): SongStateDto {
    return this.crdt.getSongState();
  }

  getDiagnostics(): CompileDiagnosticDto[] {
    return this.crdt.compileGraph({ lowLatencyArmedTrackId: null }).diagnostics;
  }

  async applyBatch(batch: ChangeBatchDto): Promise<BatchAckDto> {
    if (this.role !== "editor") throw new Error("Forbidden: viewer");
    if (this.shouldRejectBatch) throw new Error("Simulated batch rejection");
    const nowMs = Date.now();
    this.hlcCounter = nowMs > this.lastWallMs ? 0 : this.hlcCounter + 1;
    this.lastWallMs = Math.max(nowMs, this.lastWallMs);
    const stamped = {
      ...batch,
      hlc: { wall_ms: this.lastWallMs, counter: this.hlcCounter, actor_id: this.actorId },
    };
    this.appliedBatches.push(stamped);
    this.crdt.applyLocalBatch(stamped);
    this.crdt.ackLocalBatch(stamped.batch_id);
    return this.commit(stamped, 0);
  }

  async revertBatch(targetBatchId: EntityId, label?: string): Promise<BatchAckDto> {
    if (this.role !== "editor") throw new Error("Forbidden: viewer");
    this.revertedBatchIds.push(targetBatchId);
    const built =
      this.crdt instanceof MockCrdtEngine ? this.crdt.buildRevertOf(targetBatchId, label ?? "Revert") : null;
    if (!built) throw new Error("batch_not_found");
    const ack = await this.applyBatch(built.batch);
    return { ...ack, skipped_conflicts: built.skippedConflicts };
  }

  private commit(batch: ChangeBatchDto, skippedConflicts: number): BatchAckDto {
    this.seq += 1;
    this.history.unshift({
      server_seq: this.seq,
      batch_id: batch.batch_id,
      actor_id: this.actorId,
      requested_by_actor_id: this.actorId,
      actor_kind: "human",
      label: batch.label,
      applied_count: batch.writes.length + batch.assets.length,
      created_at_ms: Date.now(),
    });
    this.emitIncomingDeltaSeq(this.seq);
    return {
      batch_id: batch.batch_id,
      server_seq: this.seq,
      applied_count: batch.writes.length,
      superseded_cells: [],
      skipped_conflicts: skippedConflicts,
    };
  }

  async undo(): Promise<BatchAckDto | null> {
    if (this.role !== "editor") return null;
    const b = this.crdt.buildSelectiveUndo();
    if (!b) return null;
    return this.applyBatch(b);
  }

  async redo(): Promise<BatchAckDto | null> {
    if (this.role !== "editor") return null;
    const b = this.crdt.buildSelectiveRedo();
    if (!b) return null;
    return this.applyBatch(b);
  }

  canUndo(): boolean {
    return this.role === "editor" && this.crdt.canUndo();
  }

  canRedo(): boolean {
    return this.role === "editor" && this.crdt.canRedo();
  }

  async fetchHistory(limit = 50): Promise<HistoryEntryDto[]> {
    this.fetchHistoryCalls += 1;
    return this.history.slice(0, limit);
  }

  async listAgentTokens(): Promise<AgentTokenSummaryDto[]> {
    if (this.role !== "editor") throw new Error("Forbidden");
    return [...this.tokens];
  }

  async createAgentToken(
    label: string,
    role: Role,
  ): Promise<{ tokenId: EntityId; secretToken: string }> {
    if (this.role !== "editor") throw new Error("Forbidden");
    const tokenId = generateUuidV7();
    const secretToken = `daw_agent_${tokenId.replace(/-/g, "")}`;
    this.tokens.unshift({
      token_id: tokenId,
      label,
      role,
      created_at_ms: Date.now(),
      revoked_at_ms: null,
    });
    return { tokenId, secretToken };
  }

  async revokeAgentToken(tokenId: EntityId): Promise<void> {
    if (this.role !== "editor") throw new Error("Forbidden");
    this.tokens = this.tokens.map((t) =>
      t.token_id === tokenId ? { ...t, revoked_at_ms: Date.now() } : t,
    );
  }

  sendPresence(presence: PresenceDto): void {
    this.presenceSent.push(presence);
  }

  sendLivePreview(preview: LivePreviewDto): void {
    if (this.role !== "editor") return;
    this.livePreviewsSent.push(preview);
  }

  onStateChange(cb: () => void): () => void {
    this.stateListeners.add(cb);
    return () => {
      this.stateListeners.delete(cb);
    };
  }

  onStatusChange(cb: (status: ConnectionStatus) => void): () => void {
    this.statusListeners.add(cb);
    return () => {
      this.statusListeners.delete(cb);
    };
  }

  onPresenceChange(cb: (peers: PeerStateDto[]) => void): () => void {
    this.presenceListeners.add(cb);
    return () => {
      this.presenceListeners.delete(cb);
    };
  }

  onLivePreview(cb: (peerId: ActorId, preview: LivePreviewDto) => void): () => void {
    this.previewListeners.add(cb);
    return () => {
      this.previewListeners.delete(cb);
    };
  }
}
