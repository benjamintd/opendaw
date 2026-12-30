/** Loading a patch onto a track, and keeping a track's chain as one (PRD 0024 §3). */

import {
  MAX_WRITES_PER_BATCH,
  type CellWriteDto,
  type CrdtEnginePort,
  type EntityId,
  type PluginDescriptorDto,
} from "../contracts";
import type { DawUiSnapshot } from "./dawStore";
import { canDropToSpawnTrack, hasRoomForPatch } from "./dragSession";
import { MAX_NAME_BYTES, truncateUtf8 } from "./id";
import { chainOf, isPatchLoaded, isPlayable, patchOfTrack, patchTarget, patchWrites, type PatchItem } from "./patches";
import type { PatchStore } from "./patchStore";

export interface PatchLoaderHost {
  crdt: CrdtEnginePort;
  getSnapshot(): DawUiSnapshot;
  notify(level: "info" | "error", text: string): void;
  commit(label: string, writes: CellWriteDto[]): Promise<boolean>;
  /** The writes of a new instrument track with nothing on it. */
  newTrack(name: string): { id: EntityId; writes: CellWriteDto[] };
  /** Selects the track, with the card of its instrument in focus. `show` opens the panel with the chain. */
  focus(trackId: EntityId, pluginId: EntityId, show: boolean): void;
  /** Says what went wrong, if something did. */
  changeStore(change: () => Promise<unknown>): Promise<boolean>;
}

export class PatchLoader {
  constructor(
    private readonly host: PatchLoaderHost,
    readonly store: PatchStore,
  ) {}

  private plugins(): readonly PluginDescriptorDto[] {
    return this.host.crdt.getBuiltinPlugins();
  }

  /**
   * Puts the patch in place of all plugins of the track that it was dropped on, or on a new one for `null`,
   * in one batch. A click has no `onto`: then `patchTarget` says where.
   */
  async load({ name, devices }: Pick<PatchItem, "name" | "devices">, onto?: EntityId | null): Promise<void> {
    const { role, song, selectedTrackId } = this.host.getSnapshot();
    if (role !== "editor" || !isPlayable(devices, this.plugins())) return;
    const isDrop = onto !== undefined;
    const target = patchTarget(song, isDrop ? onto : selectedTrackId);
    const trackId = target.kind === "track" ? target.trackId : null;
    if (trackId !== null && isPatchLoaded(song, trackId, devices, this.plugins())) {
      // A second click changes nothing, and makes no undo step.
      const instrument = chainOf(song, trackId).find((p) =>
        this.plugins().some((d) => d.uri === p.plugin_uri && d.category === "instrument"),
      );
      return this.host.focus(trackId, instrument!.id, isDrop);
    }
    const fits =
      trackId === null
        ? canDropToSpawnTrack(song, { kind: "patch", name, devices }, role)
        : hasRoomForPatch(song, devices, trackId);
    if (!fits) return this.host.notify("error", "No room for the patch");

    const track = trackId === null ? this.host.newTrack(name) : { id: trackId, writes: [] };
    const patch = patchWrites(song, track.id, devices, this.plugins());
    const writes = [...track.writes, ...patch.writes];
    if (writes.length > MAX_WRITES_PER_BATCH) return this.host.notify("error", "No room for the patch");
    const committed = this.host.commit(`Patch ${name}`, writes);
    if (this.host.getSnapshot().song.plugins[patch.instrumentId]) this.host.focus(track.id, patch.instrumentId, isDrop);
    await committed;
  }

  canSave(trackId: EntityId): boolean {
    return patchOfTrack(this.host.getSnapshot().song, trackId, this.plugins()) !== null;
  }

  /** Keeps the track's chain under `name`, over the patch of that name if there is one. */
  async save(trackId: EntityId, name: string): Promise<boolean> {
    const devices = patchOfTrack(this.host.getSnapshot().song, trackId, this.plugins());
    const trimmed = truncateUtf8(name.trim(), MAX_NAME_BYTES);
    if (!devices || !trimmed) return false;
    const saved = await this.host.changeStore(() => this.store.save({ name: trimmed, devices }));
    if (saved) this.host.notify("info", "Patch saved");
    return saved;
  }

  async rename(id: string, name: string): Promise<void> {
    const trimmed = truncateUtf8(name.trim(), MAX_NAME_BYTES);
    if (trimmed) await this.host.changeStore(() => this.store.rename(id, trimmed));
  }

  async remove(id: string): Promise<void> {
    await this.host.changeStore(() => this.store.remove(id));
  }
}
