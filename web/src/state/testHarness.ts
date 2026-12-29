/** Test helpers: a booted controller over the mock ports. */

import type { SongStateDto, TrackDto } from "../contracts";
import { DawController, type DawControllerOptions } from "./dawStore";
import { createDemoSongState } from "./demoSong";
import { MockCrdtEngine } from "./mockCrdtEngine";
import { MockAudioEngine, MockSyncClient, type MockAudioEngineOptions, type MockSyncClientOptions } from "./mocks";

export const TEST_SESSION = { songId: "s1", apiBaseUrl: "https://daw.test", token: "t1" };

export interface HarnessOptions {
  song?: SongStateDto;
  audio?: MockAudioEngineOptions;
  sync?: Partial<MockSyncClientOptions>;
  controller?: Partial<DawControllerOptions>;
  crdt?: MockCrdtEngine;
}

export function createHarness(opts: HarnessOptions = {}) {
  const crdt = opts.crdt ?? new MockCrdtEngine(opts.song ?? createDemoSongState());
  const audio = new MockAudioEngine(opts.audio);
  const sync = new MockSyncClient({ crdt, ...opts.sync });
  const controller = new DawController({
    audio,
    crdt,
    sync,
    isCrossOriginIsolated: () => true,
    ...opts.controller,
  });
  const track = (name: string): TrackDto =>
    Object.values(crdt.getSongState().tracks).find((t) => t.name === name && !t.deleted)!;
  return { crdt, audio, sync, controller, track };
}

export async function bootHarness(opts: HarnessOptions = {}) {
  const harness = createHarness(opts);
  await harness.controller.boot(TEST_SESSION);
  return harness;
}
