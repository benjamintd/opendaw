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
export interface SoundStore<T extends { id: string; name: string }> {
  /** The same array until something changes. */
  getAll(): readonly T[];
  subscribe(cb: () => void): () => void;
  /** Replaces the one of the same name (and for a preset, the same plugin), if there is one. */
  save(sound: Omit<T, "id">): Promise<T>;
  rename(id: string, name: string): Promise<void>;
  remove(id: string): Promise<void>;
}

export type PresetStore = SoundStore<UserPreset>;

export const PRESETS_STORAGE_KEY = "garageblood:presets:v1";
export const MAX_USER_PRESETS = 500;

export const sameName = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

export function isParams(value: unknown): value is Readonly<Record<string, number>> {
  return typeof value === "object" && value !== null && Object.values(value).every(Number.isFinite);
}

function isUserPreset(value: unknown): value is UserPreset {
  const p = value as Partial<UserPreset> | null;
  return (
    typeof p?.id === "string" &&
    typeof p.plugin_uri === "string" &&
    typeof p.name === "string" &&
    isParams(p.params)
  );
}

/** A list in the browser's storage, under a key of its own. */
export abstract class LocalSoundStore<T extends { id: string; name: string }> implements SoundStore<T> {
  private sounds: readonly T[] = [];
  private listeners = new Set<() => void>();

  protected constructor(
    private readonly storage: Pick<Storage, "getItem" | "setItem"> | null,
    private readonly storageKey: string,
    private readonly isSound: (value: unknown) => value is T,
    /** Whether two may not have the same name. */
    private readonly areAlike: (a: Omit<T, "id">, b: Omit<T, "id">) => boolean,
  ) {
    try {
      this.sounds = this.read();
    } catch {
      // Shown as none; saving one says why.
    }
  }

  getAll(): readonly T[] {
    return this.sounds;
  }

  subscribe(cb: () => void): () => void {
    if (this.listeners.size === 0) globalThis.window?.addEventListener("storage", this.onStorage);
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
      if (this.listeners.size === 0) globalThis.window?.removeEventListener("storage", this.onStorage);
    };
  }

  async save(sound: Omit<T, "id">): Promise<T> {
    const all = this.read();
    const old = all.find((p) => this.areAlike(p, sound) && sameName(p.name, sound.name));
    if (!old && all.length >= MAX_USER_PRESETS) throw new PresetStoreError("too_many");
    const saved = { ...sound, id: old?.id ?? generateUuidV7() } as T;
    this.write(old ? all.map((p) => (p === old ? saved : p)) : [...all, saved]);
    return saved;
  }

  async rename(id: string, name: string): Promise<void> {
    const all = this.read();
    const sound = all.find((p) => p.id === id);
    if (!sound) return;
    if (all.some((p) => p !== sound && this.areAlike(p, sound) && sameName(p.name, name))) {
      throw new PresetStoreError("name_taken");
    }
    this.write(all.map((p) => (p === sound ? { ...p, name } : p)));
  }

  async remove(id: string): Promise<void> {
    this.write(this.read().filter((p) => p.id !== id));
  }

  /** Another tab changed them. */
  private readonly onStorage = (e: StorageEvent) => {
    if (e.key !== this.storageKey && e.key !== null) return;
    try {
      this.set(this.read());
    } catch {
      // Keep showing what we have.
    }
  };

  /** Always from the storage, so that two tabs do not undo each other's changes. */
  private read(): readonly T[] {
    if (!this.storage) throw new PresetStoreError("unavailable");
    let raw: string | null;
    try {
      raw = this.storage.getItem(this.storageKey);
    } catch {
      throw new PresetStoreError("unavailable");
    }
    try {
      const list: unknown = JSON.parse(raw ?? "[]");
      return Array.isArray(list) ? list.filter(this.isSound) : [];
    } catch {
      return [];
    }
  }

  private write(sounds: readonly T[]): void {
    try {
      this.storage!.setItem(this.storageKey, JSON.stringify(sounds));
    } catch (err) {
      const full = err instanceof DOMException && /quota/i.test(err.name);
      throw new PresetStoreError(full ? "full" : "unavailable");
    }
    this.set(sounds);
  }

  private set(sounds: readonly T[]): void {
    this.sounds = sounds;
    for (const cb of this.listeners) cb();
  }
}

export class LocalPresetStore extends LocalSoundStore<UserPreset> {
  constructor(storage: Pick<Storage, "getItem" | "setItem"> | null) {
    super(storage, PRESETS_STORAGE_KEY, isUserPreset, (a, b) => a.plugin_uri === b.plugin_uri);
  }
}
