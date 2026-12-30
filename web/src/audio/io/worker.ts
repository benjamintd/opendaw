/** IO worker shell around {@link IoCore}: OPFS, network, resident loads and slot scheduling. */
import { OpfsBlobFs, type BlobFs } from "./blobFs.ts";
import { IoCore } from "./ioCore.ts";
import type { FromIo, IoInit, ToIo } from "./messages.ts";

const scope = globalThis as unknown as {
  postMessage(message: FromIo, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent<ToIo>) => void) | null;
};

let core: Promise<IoCore> | null = null;

async function boot(init: IoInit): Promise<IoCore> {
  // Without OPFS (private windows) everything still works from RAM and the network.
  const fs: BlobFs | null = await OpfsBlobFs.create().catch(() => null);
  const io = new IoCore(init, {
    fs,
    post: (message, transfer = []) => scope.postMessage(message, transfer),
    now: () => performance.now(),
  });
  await io.start();

  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let tickRequested = false;
  const schedule = (ms: number) => {
    if (running) {
      if (ms === 0) tickRequested = true;
      return;
    }
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(run, ms);
  };
  const run = () => {
    timer = null;
    running = true;
    tickRequested = false;
    let next = 50;
    try {
      next = io.tick();
    } catch (error) {
      console.error("[daw-audio] IO tick failed", error);
    } finally {
      running = false;
    }
    schedule(tickRequested ? 0 : next);
  };
  io.requestTick = () => schedule(0);
  run();
  return io;
}

scope.onmessage = ({ data }) => {
  if (data.type === "init") {
    core = boot(data);
    core.then(
      () => scope.postMessage({ type: "ready" }),
      (error: unknown) => scope.postMessage({ type: "failed", message: String(error) }),
    );
    return;
  }
  void core?.then((io) => {
    try {
      io.handle(data);
    } catch (error) {
      console.error(`[daw-audio] ${data.type} failed`, error);
    }
  });
};
