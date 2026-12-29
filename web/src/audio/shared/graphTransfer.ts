/** GraphTransferSAB producer (ADR 0003 §2.2.4): single slot, latest graph wins. */
import { GRAPH_HEADER_WORDS, Graph, MAX_GRAPH_BYTES } from "./layout.ts";

export class GraphProducer {
  private readonly header: Int32Array;
  private readonly payload: Uint8Array;
  private pending: { bytes: Uint8Array; seq: number } | null = null;

  constructor(sab: SharedArrayBuffer) {
    this.header = new Int32Array(sab, 0, GRAPH_HEADER_WORDS);
    this.payload = new Uint8Array(sab, GRAPH_HEADER_WORDS * 4);
  }

  submit(bytes: Uint8Array, seq: number): void {
    if (bytes.byteLength > MAX_GRAPH_BYTES) {
      throw new RangeError(`compiled graph is ${bytes.byteLength} bytes; the limit is ${MAX_GRAPH_BYTES}`);
    }
    this.pending = { bytes, seq };
    this.flush();
  }

  /** Writes the pending graph iff the AudioWorklet has released the slot. */
  flush(): boolean {
    if (!this.pending) return true;
    if (Atomics.load(this.header, Graph.ReadSeq) !== Atomics.load(this.header, Graph.WriteSeq)) return false;
    const { bytes, seq } = this.pending;
    this.pending = null;
    this.payload.set(bytes);
    this.header[Graph.ByteLen] = bytes.byteLength;
    Atomics.store(this.header, Graph.WriteSeq, seq);
    return true;
  }
}
