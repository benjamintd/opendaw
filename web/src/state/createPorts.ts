/** The one place that picks an implementation for each port. */

import type { AudioEnginePort, CrdtEnginePort, SyncClientPort } from "../contracts";
import { SyncClient } from "../sync/syncClient";
import { createDemoSongState } from "./demoSong";
import { MockCrdtEngine } from "./mockCrdtEngine";
import { MockAudioEngine, MockSyncClient } from "./mocks";
import type { SessionConfig } from "./session";

export interface Ports {
  audio: AudioEnginePort;
  crdt: CrdtEnginePort;
  sync: SyncClientPort;
}

/** A live session gets the real engines; the demo runs on mocks, offline and silent. */
export async function createPorts(session: SessionConfig | null): Promise<Ports> {
  if (!session) {
    const crdt = new MockCrdtEngine(createDemoSongState());
    return { audio: new MockAudioEngine(), crdt, sync: new MockSyncClient({ crdt }) };
  }
  const [{ createAudioEngine }, { WasmCrdtEngine }] = await Promise.all([
    import("../audio"),
    import("./wasmCrdtEngine"),
  ]);
  const crdt = await WasmCrdtEngine.load();
  return { audio: createAudioEngine(), crdt, sync: new SyncClient({ apiBaseUrl: session.apiBaseUrl, crdt }) };
}
