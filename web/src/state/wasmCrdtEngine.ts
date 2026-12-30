/** `CrdtEnginePort` on the `daw-client` WASM module (built by `crates/daw-wasm/build.sh`). */

import type {
  AudioQuantizePlan,
  AudioQuantizeRequest,
  ChangeBatchDto,
  CompileDiagnosticDto,
  CrdtEnginePort,
  DeltaDto,
  EntityId,
  GroovePreviewDto,
  MidiExportScope,
  MidiImportPlan,
  MidiImportRequest,
  PluginDescriptorDto,
  SongStateDto,
} from "../contracts";
import init, { CrdtEngine, builtin_plugins_json } from "../wasm/daw_client/daw_client.js";
import { generateUuidV7 } from "./id";

type CompiledGraph = ReturnType<CrdtEnginePort["compileGraph"]>;

export class WasmCrdtEngine implements CrdtEnginePort {
  // The actor of each batch is set by `SyncClient`, which owns the clock and identity.
  private readonly engine = new CrdtEngine(generateUuidV7());
  private readonly plugins = JSON.parse(builtin_plugins_json()) as PluginDescriptorDto[];
  private song: { revision: number; state: SongStateDto } | null = null;
  private compiled: { revision: number; armed: EntityId | null; groove: string | undefined; graph: CompiledGraph } | null = null;

  private constructor() {}

  /** `module` defaults to the bundled `.wasm` URL; tests pass its bytes. */
  static async load(module?: BufferSource): Promise<WasmCrdtEngine> {
    await init(module && { module_or_path: module });
    return new WasmCrdtEngine();
  }

  getBuiltinPlugins(): readonly PluginDescriptorDto[] {
    return this.plugins;
  }

  getSongState(): SongStateDto {
    const revision = this.engine.revision();
    if (this.song?.revision !== revision) {
      this.song = { revision, state: JSON.parse(this.engine.songStateJson()) as SongStateDto };
    }
    return this.song.state;
  }

  tickToSample(tick: number): number {
    return this.engine.tickToSample(tick);
  }

  sampleToTick(sample: number): number {
    return this.engine.sampleToTick(sample);
  }

  mergeDelta(delta: DeltaDto): void {
    this.engine.mergeDelta(JSON.stringify(delta), Date.now());
  }

  applyLocalBatch(batch: ChangeBatchDto): void {
    this.engine.applyLocalBatch(JSON.stringify(batch));
  }

  discardLocalBatch(batchId: EntityId): boolean {
    return this.engine.discardLocalBatch(batchId);
  }

  ackLocalBatch(batchId: EntityId): boolean {
    return this.engine.ackLocalBatch(batchId);
  }

  buildSelectiveUndo(): ChangeBatchDto | null {
    return parseBatch(this.engine.buildSelectiveUndo(generateUuidV7(), Date.now()));
  }

  buildSelectiveRedo(): ChangeBatchDto | null {
    return parseBatch(this.engine.buildSelectiveRedo(generateUuidV7(), Date.now()));
  }

  canUndo(): boolean {
    return this.engine.canUndo();
  }

  canRedo(): boolean {
    return this.engine.canRedo();
  }

  planAudioQuantize(request: AudioQuantizeRequest): AudioQuantizePlan {
    return JSON.parse(this.engine.planAudioQuantize(JSON.stringify(request))) as AudioQuantizePlan;
  }

  planMidiImport(file: Uint8Array, request: MidiImportRequest): MidiImportPlan {
    return JSON.parse(this.engine.planMidiImport(file, JSON.stringify(request))) as MidiImportPlan;
  }

  exportMidi(scope: MidiExportScope): Uint8Array {
    return this.engine.exportMidi(JSON.stringify(scope));
  }

  groovedNotes(trackId: EntityId, preview: GroovePreviewDto | null): ReturnType<CrdtEnginePort["groovedNotes"]> {
    const json = this.engine.groovedNotesJson(trackId, preview ? JSON.stringify(preview) : undefined);
    return JSON.parse(json) as ReturnType<CrdtEnginePort["groovedNotes"]>;
  }

  compileGraph({ lowLatencyArmedTrackId: armed, groovePreview }: Parameters<CrdtEnginePort["compileGraph"]>[0]): CompiledGraph {
    const revision = this.engine.revision();
    const groove = groovePreview ? JSON.stringify(groovePreview) : undefined;
    if (this.compiled?.revision !== revision || this.compiled.armed !== armed || this.compiled.groove !== groove) {
      const binaryGraph = this.engine.compileGraph(armed, groove);
      const slots = JSON.parse(this.engine.trackSlotsJson()) as Record<EntityId, number>;
      const diagnostics = JSON.parse(this.engine.diagnosticsJson()) as CompileDiagnosticDto[];
      this.compiled = {
        revision,
        armed,
        groove,
        graph: { binaryGraph, trackSlotById: new Map(Object.entries(slots)), diagnostics },
      };
    }
    return this.compiled.graph;
  }
}

function parseBatch(json: string | undefined): ChangeBatchDto | null {
  return json === undefined ? null : (JSON.parse(json) as ChangeBatchDto);
}
