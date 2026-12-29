/** The module's one import: copies recordings from shared memory into WASM memory. */
import type { PackMessage } from "./messages.ts";

/** Room for more than `SAMPLE_PACKS` has. */
export const MAX_PACKS = 16;

export class PackMemory {
  private readonly flags: (Int32Array | null)[] = new Array(MAX_PACKS).fill(null);
  private readonly samples: (Int16Array | null)[] = new Array(MAX_PACKS).fill(null);
  private readonly offsets: (Int32Array | null)[] = new Array(MAX_PACKS).fill(null);
  private wasm: Int16Array | null = null;

  /** Once, right after the module is initialised: its memory never moves afterwards. */
  attach(memory: { readonly buffer: ArrayBuffer }): void {
    this.wasm = new Int16Array(memory.buffer);
  }

  /** From a MessagePort handler, never from `process()`. */
  set({ pack, data }: PackMessage): void {
    this.offsets[pack] = data && data.offsets;
    this.samples[pack] = data && new Int16Array(data.buffer);
    this.flags[pack] = data && new Int32Array(data.buffer, 0, data.offsets.length);
  }

  /** `env.daw_read_pack` (ABI.md). Audio thread: no allocation. */
  readonly read = (pack: number, zone: number, start: number, frames: number, out: number): number => {
    const flags = this.flags[pack];
    const wasm = this.wasm;
    if (flags === null || flags === undefined || wasm === null) return 0;
    if (Atomics.load(flags, zone) === 0) return 0;
    const samples = this.samples[pack]!;
    const from = this.offsets[pack]![zone] + start * 2;
    const to = out >>> 1;
    const words = frames * 2;
    for (let i = 0; i < words; i++) wasm[to + i] = samples[from + i];
    return 1;
  };
}
