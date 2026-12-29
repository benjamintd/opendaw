/** Presets that the user saved. In this browser for now; accounts will sync them (PRD 0010 §5.7). */

import { generateUuidV7 } from "./id";

export interface UserPreset {
  id: string;
  plugin_uri: string;
  name: string;
  /** Every parameter by key, so that a later default does not change the sound. */
  params: Readonly<Record<string, number>>;
}

export type PresetStoreProblem = "full" | "unavailable" | "too_many" | "name_taken";

export class PresetStoreError extends Error {
  constructor(readonly problem: PresetStoreProblem) {
    super(problem);
  }
}

/** Every change rejects with a `PresetStoreError`, and then nothing was changed. */
export interface PresetStore {
  /** The same array until something changes. */
  getAll(): readonly UserPreset[];
  subscribe(cb: () => void): () => void;
  /** Replaces the preset of the same plugin and name, if there is one. */
  save(preset: Omit<UserPreset, "id">): Promise<UserPreset>;
  rename(id: string, name: string): Promise<void>;
  remove(id: string): Promise<void>;
}

export const PRESETS_STORAGE_KEY = "garageblood:presets:v1";
export const MAX_USER_PRESETS = 500;

export const sameName = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

function isUserPreset(value: unknown): value is UserPreset {
  const p = value as Partial<UserPreset> | null;
  return (
    typeof p?.id === "string" &&
    typeof p.plugin_uri === "string" &&
    typeof p.name === "string" &&
    typeof p.params === "object" &&
    p.params !== null &&
    Object.values(p.params).every(Number.isFinite)
  );
}

export class LocalPresetStore implements PresetStore {
  private presets: readonly UserPreset[] = [];
  private listeners = new Set<() => void>();

  constructor(private readonly storage: Pick<Storage, "getItem" | "setItem"> | null) {
    try {
      this.presets = this.read();
    } catch {
      // Shown as no presets; saving one says why.
    }
  }

  getAll(): readonly UserPreset[] {
    return this.presets;
  }

  subscribe(cb: () => void): () => void {
    if (this.listeners.size === 0) globalThis.window?.addEventListener("storage", this.onStorage);
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
      if (this.listeners.size === 0) globalThis.window?.removeEventListener("storage", this.onStorage);
    };
  }

  async save(preset: Omit<UserPreset, "id">): Promise<UserPreset> {
    const all = this.read();
    const old = all.find((p) => p.plugin_uri === preset.plugin_uri && sameName(p.name, preset.name));
    if (!old && all.length >= MAX_USER_PRESETS) throw new PresetStoreError("too_many");
    const saved = { ...preset, id: old?.id ?? generateUuidV7() };
    this.write(old ? all.map((p) => (p === old ? saved : p)) : [...all, saved]);
    return saved;
  }

  async rename(id: string, name: string): Promise<void> {
    const all = this.read();
    const preset = all.find((p) => p.id === id);
    if (!preset) return;
    if (all.some((p) => p !== preset && p.plugin_uri === preset.plugin_uri && sameName(p.name, name))) {
      throw new PresetStoreError("name_taken");
    }
    this.write(all.map((p) => (p === preset ? { ...p, name } : p)));
  }

  async remove(id: string): Promise<void> {
    this.write(this.read().filter((p) => p.id !== id));
  }

  /** Another tab changed them. */
  private readonly onStorage = (e: StorageEvent) => {
    if (e.key !== PRESETS_STORAGE_KEY && e.key !== null) return;
    try {
      this.set(this.read());
    } catch {
      // Keep showing what we have.
    }
  };

  /** Always from the storage, so that two tabs do not undo each other's changes. */
  private read(): readonly UserPreset[] {
    if (!this.storage) throw new PresetStoreError("unavailable");
    let raw: string | null;
    try {
      raw = this.storage.getItem(PRESETS_STORAGE_KEY);
    } catch {
      throw new PresetStoreError("unavailable");
    }
    try {
      const list: unknown = JSON.parse(raw ?? "[]");
      return Array.isArray(list) ? list.filter(isUserPreset) : [];
    } catch {
      return [];
    }
  }

  private write(presets: readonly UserPreset[]): void {
    try {
      this.storage!.setItem(PRESETS_STORAGE_KEY, JSON.stringify(presets));
    } catch (err) {
      const full = err instanceof DOMException && /quota/i.test(err.name);
      throw new PresetStoreError(full ? "full" : "unavailable");
    }
    this.set(presets);
  }

  private set(presets: readonly UserPreset[]): void {
    this.presets = presets;
    for (const cb of this.listeners) cb();
  }
}
