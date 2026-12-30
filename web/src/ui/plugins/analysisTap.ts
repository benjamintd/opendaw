/**
 * Coordinates the single lock-free plugin analysis tap SAB across all visible EQ4 / Spectrum cards
 * (PRD 0022 §4). Scoped per `DawController` via WeakMap so tests stay completely isolated.
 *
 * Priority when multiple cards are open:
 * 1. Hovered active card
 * 2. Focused / last-interacted active card (`controller.getSnapshot().focusedPluginId`)
 * 3. Most recently registered active card
 * Clears the tap (`pluginId: null`) immediately when the last active card unmounts or turns Off.
 */
import type { EntityId } from "../../contracts";
import type { DawController } from "../../state/dawStore";

interface TapEntry {
  pluginId: EntityId;
  capturePre: boolean;
  order: number;
}

type ActiveListener = (activePluginId: EntityId | null) => void;

class AnalysisTapCoordinator {
  private readonly controller: DawController;
  private readonly entries = new Map<EntityId, TapEntry>();
  private readonly listeners = new Set<ActiveListener>();
  private nextOrder = 1;
  private hoveredId: EntityId | null = null;
  private lastClickedId: EntityId | null = null;
  private sentPluginId: EntityId | null = null;
  private sentCapturePre = false;
  private notifiedPluginId: EntityId | null = null;
  private unsubscribeStore: (() => void) | null = null;

  constructor(controller: DawController) {
    this.controller = controller;
  }

  private ensureStoreSub(): void {
    if (this.unsubscribeStore !== null) return;
    this.unsubscribeStore = this.controller.subscribe(() => this.reconcile());
  }

  private dropStoreSubIfEmpty(): void {
    if (this.entries.size > 0 || this.listeners.size > 0) return;
    this.unsubscribeStore?.();
    this.unsubscribeStore = null;
  }

  /** Registers or updates an open analyzer card. Pass `active = false` when switched to Off. */
  setCard(pluginId: EntityId, active: boolean, capturePre: boolean): void {
    if (active) {
      const existing = this.entries.get(pluginId);
      if (existing) {
        existing.capturePre = capturePre;
      } else {
        this.entries.set(pluginId, { pluginId, capturePre, order: this.nextOrder++ });
      }
      this.ensureStoreSub();
    } else {
      this.entries.delete(pluginId);
      if (this.hoveredId === pluginId) this.hoveredId = null;
      if (this.lastClickedId === pluginId) this.lastClickedId = null;
    }
    this.reconcile();
    this.dropStoreSubIfEmpty();
  }

  /** Removes a card when unmounted. */
  removeCard(pluginId: EntityId): void {
    this.setCard(pluginId, false, false);
  }

  setHovered(pluginId: EntityId, hovered: boolean): void {
    if (hovered) {
      if (this.hoveredId === pluginId) return;
      this.hoveredId = pluginId;
    } else if (this.hoveredId === pluginId) {
      this.hoveredId = null;
    } else {
      return;
    }
    this.reconcile();
  }

  markInteracted(pluginId: EntityId): void {
    if (this.lastClickedId === pluginId) return;
    this.lastClickedId = pluginId;
    this.reconcile();
  }

  activePluginId(): EntityId | null {
    return this.pickTarget()?.pluginId ?? null;
  }

  subscribe(cb: ActiveListener): () => void {
    this.listeners.add(cb);
    this.ensureStoreSub();
    cb(this.activePluginId());
    return () => {
      this.listeners.delete(cb);
      this.dropStoreSubIfEmpty();
    };
  }

  private pickTarget(): TapEntry | null {
    if (this.entries.size === 0) return null;
    if (this.hoveredId !== null) {
      const hovered = this.entries.get(this.hoveredId);
      if (hovered) return hovered;
    }
    const focusedId = this.controller.getSnapshot().focusedPluginId;
    if (focusedId !== null) {
      const focused = this.entries.get(focusedId);
      if (focused) return focused;
    }
    if (this.lastClickedId !== null) {
      const clicked = this.entries.get(this.lastClickedId);
      if (clicked) return clicked;
    }
    let latest: TapEntry | null = null;
    for (const entry of this.entries.values()) {
      if (latest === null || entry.order > latest.order) latest = entry;
    }
    return latest;
  }

  private reconcile(): void {
    const target = this.pickTarget();
    const nextPluginId = target?.pluginId ?? null;
    const nextCapturePre = target?.capturePre ?? false;

    const changed = nextPluginId !== this.sentPluginId || nextCapturePre !== this.sentCapturePre;
    const activeChanged = nextPluginId !== this.notifiedPluginId;

    if (changed && this.controller.audio.getSpectrumTapReader() !== null) {
      this.sentPluginId = nextPluginId;
      this.sentCapturePre = nextCapturePre;
      this.controller.audio.sendCommand({
        kind: "set_analysis_tap",
        pluginId: nextPluginId,
        capturePre: nextCapturePre,
      });
    } else if (!this.controller.getSnapshot().booted) {
      this.sentPluginId = null;
      this.sentCapturePre = false;
    }

    if (activeChanged) {
      this.notifiedPluginId = nextPluginId;
      for (const cb of this.listeners) cb(nextPluginId);
    }
  }
}

const coordinators = new WeakMap<DawController, AnalysisTapCoordinator>();

export function analysisTapCoordinator(controller: DawController): AnalysisTapCoordinator {
  let coord = coordinators.get(controller);
  if (!coord) {
    coord = new AnalysisTapCoordinator(controller);
    coordinators.set(controller, coord);
  }
  return coord;
}
