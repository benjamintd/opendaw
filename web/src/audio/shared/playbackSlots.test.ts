// @vitest-environment node
import { Worker } from "node:worker_threads";
import { describe, expect, it } from "vitest";
import { seededRandom } from "../testing/rig.ts";
import { SLOT_CAPACITY, SLOT_WORDS, Slot, Tel, createEngineSabs } from "./layout.ts";
import { SlotProducer, Voice, ackEpoch, consumeSlot } from "./playbackSlots.ts";

const CLIP = Int32Array.of(1, 2, 3, 4);
const SEQ = 2;

function setup() {
  const sabs = createEngineSabs();
  const tel = new Int32Array(sabs.telemetry);
  const producer = new SlotProducer(sabs.playback, sabs.telemetry, () => {
    throw new Error("slept");
  });
  const dst = new Float32Array(256);
  const meta = new Int32Array(8);
  const consume = (clock: number) =>
    ackEpoch(producer.slots, 0) ? consumeSlot(producer.slots, producer.samples, 0, clock, SEQ, dst, 0, meta, 0) : -1;
  const open = (origin: number, channels: 1 | 2 = 1) => {
    expect(producer.quiesce([0])).toBe(true);
    producer.bind(0, { originClock: origin, channels, clipIdWords: CLIP, mapSeq: SEQ });
    producer.ready(0);
  };
  const append = (from: number, n: number) => {
    const s = Float32Array.from({ length: n }, (_, i) => from + i + 1);
    producer.append(0, s, null, n);
  };
  const word = (w: number) => producer.slots[w];
  return { sabs, tel, producer, dst, meta, consume, open, append, word };
}

describe("quiesce handshake", () => {
  it("owns slots at once when the worklet is not running", () => {
    const { producer, word } = setup();
    expect(producer.quiesce([0])).toBe(true);
    expect(word(Slot.Epoch)).toBe(1);
    expect(word(Slot.AckEpoch)).toBe(0);
  });

  it("waits for the acknowledgement of a running worklet", () => {
    const { sabs, tel, consume } = setup();
    tel[Tel.WorkletRunning] = 1;
    let sleeps = 0;
    const producer = new SlotProducer(sabs.playback, sabs.telemetry, () => {
      if (++sleeps === 3) consume(0);
    });
    expect(producer.quiesce([0])).toBe(true);
    expect(sleeps).toBe(3);
    expect(producer.slots[Slot.AckEpoch]).toBe(1);
  });

  it("stops waiting when the worklet stops, and gives up on one that never answers", () => {
    const { sabs, tel } = setup();
    tel[Tel.WorkletRunning] = 1;
    let sleeps = 0;
    const stopping = new SlotProducer(sabs.playback, sabs.telemetry, () => {
      if (++sleeps === 2) tel[Tel.WorkletRunning] = 0;
    });
    expect(stopping.quiesce([0])).toBe(true);
    tel[Tel.WorkletRunning] = 1;
    expect(new SlotProducer(sabs.playback, sabs.telemetry, () => {}).quiesce([1])).toBe(false);
  });

  it("refuses to rebind a READY slot", () => {
    const { producer } = setup();
    expect(() => producer.bind(0, { originClock: 0, channels: 1, clipIdWords: CLIP, mapSeq: SEQ })).toThrow();
  });
});

describe("consumer", () => {
  it("skips a clip that starts later and pads a negative needed_pos", () => {
    const { consume, open, append, dst, meta, word } = setup();
    open(200);
    append(0, 1_000);
    expect(consume(0)).toBe(Voice.Inactive); // needed_pos = -200 <= -128
    expect(consume(128)).toBe(Voice.Active); // needed_pos = -72
    expect([dst[71], dst[72], dst[127]]).toEqual([0, 1, 56]);
    expect([...meta]).toEqual([1, 1, 2, 3, 4, 72, 128, 0]);
    expect(word(Slot.ReadPos)).toBe(56);
  });

  it("zero-pads the natural end without counting an underrun", () => {
    const { producer, consume, open, append, dst, meta, word } = setup();
    open(0);
    producer.setStreamEnd(0, 200);
    append(0, 200);
    expect(consume(0)).toBe(Voice.Active);
    expect(consume(128)).toBe(Voice.Active);
    expect([dst[71], dst[72]]).toEqual([200, 0]);
    expect([meta[5], meta[6]]).toEqual([0, 72]);
    expect(consume(256)).toBe(Voice.Inactive);
    expect(word(Slot.UnderrunCount)).toBe(0);
  });

  it("skips late samples so the stream never drifts", () => {
    const { producer, consume, open, append, dst, word } = setup();
    open(0);
    append(0, 100);
    expect(consume(0)).toBe(Voice.Underrun);
    expect([word(Slot.UnderrunCount), word(Slot.ReadPos)]).toEqual([1, 100]);
    producer.skip(0, 28);
    append(128, 128);
    expect(consume(128)).toBe(Voice.Active);
    expect(dst[0]).toBe(129);
  });

  it("copies across the ring boundary in two parts", () => {
    const { consume, open, append, dst } = setup();
    open(0);
    const start = SLOT_CAPACITY - 64;
    append(0, SLOT_CAPACITY);
    for (let c = 0; c + 128 <= start; c += 128) consume(c);
    consume(start - 64);
    append(SLOT_CAPACITY, 1_000);
    expect(consume(start)).toBe(Voice.Active);
    expect([...dst.subarray(0, 128)]).toEqual(Array.from({ length: 128 }, (_, i) => start + i + 1));
  });

  it("ignores slots of another transport map, and positions wrap as i32", () => {
    const { producer, consume, open, append, dst } = setup();
    open(0x7fffffc0); // 64 before the i32 boundary
    append(0, 1_000);
    expect(consume(-0x80000000 + 64)).toBe(Voice.Active); // clock wrapped: needed_pos = 128
    expect(dst[0]).toBe(129);
    producer.slots[Slot.MapSeq] = 4;
    expect(consume(-0x80000000 + 64)).toBe(Voice.Inactive);
  });
});

describe("randomised producer/consumer", () => {
  it("never plays a wrong sample, whatever the interleaving", () => {
    for (let seed = 1; seed <= 200; seed++) {
      const rnd = seededRandom(seed);
      const { producer, consume, tel, dst, meta, word } = setup();
      tel[Tel.WorkletRunning] = 1;
      let clock = 0;
      let bias = 0;
      let origin = 0;
      let written = 0;
      let end = -1;
      const step = () => {
        const result = consume(clock);
        if (result === Voice.Active) {
          for (let i = meta[5]; i < meta[6]; i++) {
            if (dst[i] !== bias + (clock + i - origin)) throw new Error(`seed ${seed}: clock ${clock + i}`);
          }
        }
        if (result === Voice.Inactive && end >= 0 && word(Slot.MapSeq) === SEQ) {
          expect(clock + 128 <= origin || clock >= origin + end).toBe(true);
        }
        clock += 128;
      };
      const p = new SlotProducer(producer.slots.buffer as SharedArrayBuffer, tel.buffer as SharedArrayBuffer, step);
      for (let op = 0; op < 300; op++) {
        const r = rnd();
        if (r < 0.04 || op === 0) {
          expect(p.quiesce([0])).toBe(true);
          bias = Math.floor(rnd() * 1_000) * 1_000;
          origin = clock + Math.floor((rnd() - 0.3) * 1_000);
          written = 0;
          end = -1;
          p.bind(0, { originClock: origin, channels: 1, clipIdWords: CLIP, mapSeq: SEQ });
          p.ready(0);
        } else if (r < 0.5 && end < 0) {
          const behind = clock - origin - written;
          if (behind > 0) {
            p.skip(0, Math.min(behind, p.space(0)));
            written += Math.min(behind, SLOT_CAPACITY);
          }
          const n = Math.min(p.space(0), 1 + Math.floor(rnd() * 700));
          if (rnd() < 0.05) {
            end = written + n;
            p.setStreamEnd(0, end);
          }
          p.append(0, Float32Array.from({ length: n }, (_, i) => bias + written + i), null, n);
          written += n;
          const used = (word(Slot.WritePos) - word(Slot.ReadPos)) | 0;
          expect(used).toBeLessThanOrEqual(SLOT_CAPACITY);
        } else {
          step();
        }
      }
    }
  });

  it("holds under real threads", async () => {
    // The consumer runs in its own thread against this thread's producer.
    const sabs = createEngineSabs();
    const tel = new Int32Array(sabs.telemetry);
    const url = new URL("../testing/slotConsumerThread.ts", import.meta.url);
    const worker = new Worker(url, {
      workerData: sabs,
      execArgv: ["--experimental-strip-types", "--no-warnings"],
    });
    const failed = new Promise<never>((_, reject) => worker.on("error", reject));
    const report = new Promise<{ active: number; bad: number }>((resolve) => worker.on("message", resolve));
    await Promise.race([failed, new Promise((resolve) => worker.once("online", resolve))]);
    const p = new SlotProducer(sabs.playback, sabs.telemetry);
    while (Atomics.load(tel, Tel.WorkletRunning) === 0) await new Promise((r) => setTimeout(r, 1));
    const rnd = seededRandom(7);
    const deadline = Date.now() + 1_500;
    let rebinds = 0;
    while (Date.now() < deadline) {
      // Each stream encodes its own origin, so stale audio is detectable.
      expect(p.quiesce([0])).toBe(true);
      const origin = Atomics.load(tel, Tel.PlaybackClock) + 512;
      p.bind(0, { originClock: origin, channels: 1, clipIdWords: CLIP, mapSeq: SEQ });
      p.ready(0);
      rebinds++;
      let written = 0;
      for (let k = 0; k < 40; k++) {
        const n = Math.min(p.space(0), 1 + Math.floor(rnd() * 4_000));
        const wave = Float32Array.from({ length: n }, (_, i) => (origin + written + i) % 8_388_608);
        p.append(0, wave, null, n);
        written += n;
      }
      await new Promise((r) => setTimeout(r, 0));
    }
    Atomics.store(tel, Tel.MapBase, 1); // tells the thread to finish
    const result = await Promise.race([failed, report]);
    await worker.terminate();
    expect(result.bad).toBe(0);
    expect(result.active).toBeGreaterThan(100);
    expect(rebinds).toBeGreaterThan(20);
    expect(SLOT_WORDS * 4 * 16).toBe(sabs.playback.byteLength);
  }, 20_000);
});
