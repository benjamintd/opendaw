/** Real-thread half of the slot stress test: plays the AudioWorklet's part. */
import { parentPort, workerData } from "node:worker_threads";
import { Tel, type EngineSabs } from "../shared/layout.ts";
import { ackEpoch, consumeSlot } from "../shared/playbackSlots.ts";

const sabs = workerData as EngineSabs;
const slots = new Int32Array(sabs.playback);
const samples = new Float32Array(sabs.playback);
const tel = new Int32Array(sabs.telemetry);
const dst = new Float32Array(256);
const meta = new Int32Array(8);
let clock = 0;
let active = 0;
let bad = 0;
while (Atomics.load(tel, Tel.MapBase) === 0) {
  Atomics.store(tel, Tel.WorkletRunning, 1);
  if (ackEpoch(slots, 0) && consumeSlot(slots, samples, 0, clock, 2, dst, 0, meta, 0) === 1) {
    active++;
    for (let i = meta[5]; i < meta[6]; i++) if (dst[i] !== (clock + i) % 8_388_608) bad++;
  }
  clock += 128;
  Atomics.store(tel, Tel.PlaybackClock, clock);
  for (let spin = 0; spin < 2_000; spin++) Atomics.load(tel, Tel.SleepWord);
}
parentPort!.postMessage({ active, bad });
