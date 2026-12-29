import { describe, expect, it } from "vitest";
import { MAX_WRITES_PER_BATCH, type ClipDto, type NoteDto, type SongStateDto } from "../contracts";
import { notesByClip } from "./clips";
import { MIN_SWIPE_SAMPLES } from "./comp";
import { createDemoSongState } from "./demoSong";
import { generateUuidV7 } from "./id";
import { COMP_CROSSFADE_SAMPLES, takeStacks, type TakeStack } from "./takes";
import { bootHarness } from "./testHarness";

type Harness = Awaited<ReturnType<typeof bootHarness>>;
type AudioClip = Extract<ClipDto, { kind: "audio" }>;

const XF = COMP_CROSSFADE_SAMPLES;
const LOOP = 384_000;

/** Same numbers on every run. */
function randomFrom(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 2 ** 32) * below);
  };
}

interface TakeSpec {
  start: number;
  length: number;
  offset?: number;
  hash?: string;
  mute?: boolean;
  gainDb?: number;
  fadeIn?: number;
  fadeOut?: number;
}

/** A song whose guitar track has only these takes, the last of them audible. */
function songWithTakes(takes: readonly TakeSpec[]): { song: SongStateDto; trackId: string; ids: string[] } {
  const song = createDemoSongState();
  const trackId = Object.values(song.tracks).find((t) => t.name === "Guitar")!.id;
  song.clips = {};
  const [template] = Object.values(song.audio_assets);
  const ids = takes.map((take, i) => {
    const id = generateUuidV7();
    const hash = take.hash ?? String(i + 1).repeat(64);
    song.audio_assets[hash] ??= { ...template, hash, total_samples: 10_000_000 };
    song.clips[id] = {
      id,
      track_id: trackId,
      name: `Take ${i + 1}`,
      kind: "audio",
      start: { type: "samples", value: take.start },
      mute: take.mute ?? i < takes.length - 1,
      deleted: false,
      asset_hash: hash,
      asset_offset_samples: take.offset ?? 0,
      length_samples: take.length,
      gain_db: take.gainDb ?? 0,
      fade_in_samples: take.fadeIn ?? 0,
      fade_out_samples: take.fadeOut ?? 0,
    };
    return id;
  });
  return { song, trackId, ids };
}

/** `count` passes over one loop, in one recording. */
const loopPasses = (count: number): TakeSpec[] =>
  Array.from({ length: count }, (_, i) => ({ start: 96_000, length: LOOP, offset: 1_234 + i * LOOP, hash: "e".repeat(64) }));

const stacksOn = (h: Harness, trackId: string) => takeStacks(h.controller.getSnapshot().song, h.crdt, trackId);

function onlyStack(h: Harness, trackId: string): TakeStack {
  const stacks = stacksOn(h, trackId);
  expect(stacks).toHaveLength(1);
  return stacks[0];
}

const heard = (h: Harness, trackId: string) =>
  Object.values(h.crdt.getSongState().clips)
    .filter((c): c is AudioClip => c.kind === "audio" && !c.deleted && !c.mute && c.track_id === trackId)
    .map((c) => ({ clip: c, start: h.controller.clipStartSample(c), end: h.controller.clipStartSample(c) + c.length_samples }))
    .sort((a, b) => a.start - b.start);

/** `[take, start, end]` of what is heard, each up to where the next take starts. */
const comp = (h: Harness, trackId: string) => {
  const all = heard(h, trackId);
  return all.map(({ clip, start, end }, i) => [clip.name, start, Math.min(end, all[i + 1]?.start ?? end)]);
};

/** What must not change: the takes, their numbers, and what each has where. */
const identity = (stack: TakeStack) =>
  stack.lanes.map((lane) => ({
    number: lane.number,
    name: lane.name,
    origins: [...new Set(lane.pieces.map((p) => p.origin))],
    covers: lane.pieces.reduce<[number, number][]>((ranges, p) => {
      const prev = ranges.at(-1);
      if (prev?.[1] === p.start) prev[1] = p.end;
      else ranges.push([p.start, p.end]);
      return ranges;
    }, []),
  }));

function measure(ranges: readonly (readonly [number, number])[]): number {
  let total = 0;
  let at = -Infinity;
  for (const [start, end] of [...ranges].sort((a, b) => a[0] - b[0])) {
    total += Math.max(0, end - Math.max(at, start));
    at = Math.max(at, end);
  }
  return total;
}

/** One take at a time, except in crossfades between different takes. */
function expectCleanComp(h: Harness, trackId: string): void {
  const all = heard(h, trackId);
  const stack = onlyStack(h, trackId);
  const laneOf = (id: string) => stack.lanes.find((l) => l.pieces.some((p) => p.clip.id === id));
  all.forEach((a, i) => {
    expect(a.clip.fade_in_samples + a.clip.fade_out_samples).toBeLessThanOrEqual(a.clip.length_samples);
    expect(a.clip.asset_offset_samples).toBeGreaterThanOrEqual(0);
    for (const b of all.slice(i + 1)) {
      const shared = a.end - b.start;
      if (shared <= 0) break;
      expect(shared).toBeLessThanOrEqual(XF);
      expect(laneOf(a.clip.id)).not.toBe(laneOf(b.clip.id));
      expect([a.clip.fade_out_samples, b.clip.fade_in_samples]).toEqual([shared, shared]);
      expect(all[i + 1]).toBe(b); // Never three at once.
    }
  });
  // Nothing is left cut that could be one clip.
  for (const { pieces } of stack.lanes) {
    pieces.slice(1).forEach((p, i) => {
      if (p.start === pieces[i].end) expect(p.clip.mute).not.toBe(pieces[i].clip.mute);
    });
  }
}

describe("quick-swipe comping", () => {
  it("cuts at the swipe, crossfades for 8 ms, and is one undo step", async () => {
    const { song, trackId, ids } = songWithTakes([{ start: 0, length: 96_000 }, { start: 0, length: 96_000 }]);
    const h = await bootHarness({ song });
    const before = JSON.stringify(h.crdt.getSongState().clips);
    await h.controller.swipeTakes([ids[0]], 24_000, 48_000);
    expect(h.sync.appliedBatches).toHaveLength(1);
    expect(comp(h, trackId)).toEqual([
      ["Take 2", 0, 24_000],
      ["Take 1", 24_000, 48_000],
      ["Take 2", 48_000, 96_000],
    ]);
    expect(heard(h, trackId).map(({ clip, end }) => [end, clip.fade_in_samples, clip.fade_out_samples])).toEqual([
      [24_000 + XF, 0, XF],
      [48_000 + XF, XF, XF],
      [96_000, XF, 0],
    ]);
    expectCleanComp(h, trackId);
    await h.controller.undo();
    const live = Object.values(h.crdt.getSongState().clips).filter((c) => !c.deleted);
    expect(JSON.stringify(Object.fromEntries(live.map((c) => [c.id, c])))).toBe(before);
  });

  it("joins fragments again when a take is swiped back", async () => {
    const { song, trackId, ids } = songWithTakes(loopPasses(3));
    const h = await bootHarness({ song });
    for (let i = 0; i < 10; i += 1) {
      await h.controller.swipeTakes([ids[0]], 144_000, 240_000);
      await h.controller.swipeTakes([ids[2]], 120_000, 264_000);
    }
    const clips = Object.values(h.crdt.getSongState().clips).filter((c) => !c.deleted);
    expect(clips.map((c) => c.id).sort()).toEqual(ids);
    expect(clips).toMatchObject(clips.map(() => ({ length_samples: LOOP, fade_in_samples: 0, fade_out_samples: 0 })));
    expect(comp(h, trackId)).toEqual([["Take 3", 96_000, 96_000 + LOOP]]);
  });

  it("widens a short swipe, and takes slivers with it", async () => {
    const { song, trackId, ids } = songWithTakes(loopPasses(2));
    const h = await bootHarness({ song });
    await h.controller.swipeTakes([ids[0]], 200_000, 200_010);
    expect(comp(h, trackId)[1]).toEqual(["Take 1", 200_000, 200_000 + MIN_SWIPE_SAMPLES]);
    await h.controller.swipeTakes([ids[0]], 97_000, 199_000);
    expect(comp(h, trackId)[0]).toEqual(["Take 1", 96_000, 200_000 + MIN_SWIPE_SAMPLES]);
  });

  it("only takes over where the take has something, and fades out before its end", async () => {
    const { song, trackId, ids } = songWithTakes([{ start: 48_000, length: 96_000 }, { start: 0, length: 192_000 }]);
    const h = await bootHarness({ song });
    await h.controller.swipeTakes([ids[0]], 0, 192_000);
    expect(comp(h, trackId)).toEqual([
      ["Take 2", 0, 48_000],
      ["Take 1", 48_000, 144_000 - XF],
      ["Take 2", 144_000 - XF, 192_000],
    ]);
    expectCleanComp(h, trackId);
  });

  it("keeps long fades and other gains apart", async () => {
    const { song, trackId, ids } = songWithTakes([
      { start: 0, length: 192_000, fadeIn: 24_000, fadeOut: 9_600 },
      { start: 0, length: 192_000 },
    ]);
    const h = await bootHarness({ song });
    await h.controller.swipeTakes([ids[0]], 96_000, 192_000);
    await h.controller.swipeTakes([ids[0]], 0, 96_000);
    expect(heard(h, trackId).map((c) => [c.clip.fade_in_samples, c.clip.fade_out_samples])).toEqual([[24_000, 9_600]]);

    await h.controller.swipeTakes([ids[1]], 96_000, 144_000);
    const tail = heard(h, trackId).at(-1)!.clip;
    await h.controller.setClipGain(tail.id, -6);
    await h.controller.swipeTakes([ids[0]], 96_000, 144_000);
    expect(heard(h, trackId).map((c) => [c.start, c.end, c.clip.gain_db])).toEqual([
      [0, 144_000, 0],
      [144_000, 192_000, -6],
    ]);
  });

  it("does nothing for a viewer, or where the take is silent", async () => {
    const { song, ids } = songWithTakes([{ start: 0, length: 96_000 }, { start: 0, length: 192_000 }]);
    const viewer = await bootHarness({ song: structuredClone(song), sync: { role: "viewer" } });
    await viewer.controller.swipeTakes([ids[0]], 0, 48_000);
    expect(viewer.sync.appliedBatches).toHaveLength(0);
    const h = await bootHarness({ song });
    await h.controller.swipeTakes([ids[0]], 120_000, 180_000);
    expect(h.sync.appliedBatches).toHaveLength(0);
  });

  it("cycles through the takes of one fragment", async () => {
    const { song, trackId, ids } = songWithTakes(loopPasses(3));
    const h = await bootHarness({ song });
    await h.controller.swipeTakes([ids[0]], 192_000, 288_000);
    await h.controller.cycleTake();
    expect(comp(h, trackId)[1]).toEqual(["Take 2", 192_000, 288_000]);
    await h.controller.cycleTake();
    expect(comp(h, trackId)).toEqual([["Take 3", 96_000, 96_000 + LOOP]]);
  });

  const RAGGED: TakeSpec[] = [
    { start: 0, length: 400_000 },
    { start: 10_000, length: 380_000, offset: 5_000 },
    { start: 48_000, length: 300_100, offset: 48_000 },
    { start: 0, length: 420_000, offset: 77 },
  ];
  it.each([
    ["passes of one loop", loopPasses(5), true],
    ["separate recordings", loopPasses(4).map(({ start, length }) => ({ start, length })), true],
    ["takes of different lengths", RAGGED, false],
  ] as const)("holds its invariants over many random swipes of %s", async (_name, takes, isEven) => {
    for (let seed = 1; seed <= 6; seed += 1) {
      const random = randomFrom(seed);
      const { song, trackId, ids } = songWithTakes(takes);
      const h = await bootHarness({ song });
      const before = identity(onlyStack(h, trackId));
      const covered = () => measure(heard(h, trackId).map((c) => [c.start, c.end] as const));
      const full = covered();
      for (let i = 0; i < 120; i += 1) {
        const batches = h.sync.appliedBatches.length;
        const lane = random(takes.length);
        const from = random(500_000);
        // Mostly on a grid, so that edges meet.
        const [a, b] = random(3) > 0 ? [from - (from % 12_000), 12_000 * (1 + random(12))] : [from, random(60_000)];
        const snapshot = JSON.stringify(comp(h, trackId));
        const { clips } = h.crdt.getSongState();
        // Any fragment stands for its take.
        const pieces = onlyStack(h, trackId).lanes[lane].pieces;
        await h.controller.swipeTakes([pieces[random(pieces.length)].clip.id], a, a + b);
        const added = h.sync.appliedBatches.slice(batches);
        expect(added.length).toBeLessThanOrEqual(1);
        expect(added[0]?.writes.length ?? 0).toBeLessThanOrEqual(MAX_WRITES_PER_BATCH);

        expectCleanComp(h, trackId);
        expect(identity(onlyStack(h, trackId))).toEqual(before);
        expect(covered()).toBe(full);
        const middle = a + b / 2;
        const [cover] = before[lane].covers;
        if (b >= MIN_SWIPE_SAMPLES && middle > cover[0] + 2_000 && middle < cover[1] - 2_000) {
          const at = heard(h, trackId).filter((c) => c.start <= middle && c.end > middle).at(-1)!;
          expect(at.clip.name).toBe(before[lane].name);
        }
        if (isEven) expect(heard(h, trackId)[0].start).toBe(96_000);
        if (added.length > 0 && random(5) === 0) {
          await h.controller.undo();
          expect(JSON.stringify(comp(h, trackId))).toBe(snapshot);
          expect(Object.values(h.crdt.getSongState().clips).filter((c) => !c.deleted)).toEqual(
            expect.arrayContaining(Object.values(clips).filter((c) => !c.deleted)),
          );
        }
      }
      // Back to one take everywhere: nothing is left of the comp.
      if (!isEven) continue;
      await h.controller.swipeTakes([onlyStack(h, trackId).lanes[0].pieces[0].clip.id], 0, 2_000_000);
      const live = Object.values(h.crdt.getSongState().clips).filter((c) => !c.deleted);
      expect(live).toHaveLength(ids.length);
    }
  }, 30_000);
});

describe("the takes of a comp", () => {
  it("tells passes of one recording apart, but not its slices", async () => {
    const hash = "e".repeat(64);
    const slices = (pass: number) =>
      [0, 95_000, 193_000, 290_000].map((at, i, all): TakeSpec => {
        // Each starts a little off from where it was played, and reaches over the next.
        const startOf = (k: number) => 96_000 + all[k] + (k % 2 ? 700 : 0) + pass * 100;
        const end = i + 1 < all.length ? startOf(i + 1) + XF : 96_000 + LOOP;
        const length = end - startOf(i);
        return { start: startOf(i), length, offset: 1_000 + pass * LOOP + at, hash, mute: pass === 0, fadeIn: XF, fadeOut: XF };
      });
    const names = [
      ["Take 1", "Take 2", "Take 3", "Take 4"],
      ["Take 5", "Take 6", "Take 7", "Take 8"],
    ];
    // A take that was not sliced holds them all together.
    const whole = songWithTakes([...slices(0), ...slices(1), { start: 96_000, length: LOOP + 5_000, mute: true }]);
    const h = await bootHarness({ song: whole.song });
    const { lanes } = onlyStack(h, whole.trackId);
    expect(lanes.map((l) => l.pieces.map((p) => p.clip.name))).toEqual([...names, ["Take 9"]]);
    const before = identity(onlyStack(h, whole.trackId)).map((l) => [l.number, l.covers]);
    await h.controller.swipeTakes([lanes[0].pieces[0].clip.id], 150_000, 340_000);
    await h.controller.swipeTakes([lanes[2].pieces[0].clip.id], 200_000, 220_000);
    expect(identity(onlyStack(h, whole.trackId)).map((l) => [l.number, l.covers])).toEqual(before);

    // Without it they hold each other together.
    const sliced = songWithTakes([...slices(0), ...slices(1)]);
    const g = await bootHarness({ song: sliced.song });
    const stack = onlyStack(g, sliced.trackId);
    expect(stack.lanes.map((l) => l.pieces.map((p) => p.clip.name))).toEqual(names);
    await g.controller.swipeTakes([stack.lanes[0].pieces[0].clip.id], 96_000, 300_000);
    expect(comp(g, sliced.trackId).map(([name]) => name)).toEqual(["Take 1", "Take 2", "Take 3", "Take 7", "Take 8"]);
  });

  it("keeps the first and last pass of a loop apart when they do not overlap", async () => {
    const hash = "e".repeat(64);
    const { song, trackId } = songWithTakes([
      { start: 96_000 + LOOP - 96_000, length: 96_000, offset: 1_234, hash },
      { start: 96_000, length: LOOP, offset: 1_234 + 96_000, hash },
      { start: 96_000, length: LOOP / 2, offset: 1_234 + 96_000 + LOOP, hash },
    ]);
    const h = await bootHarness({ song });
    expect(onlyStack(h, trackId).lanes.map((l) => [l.name, l.pieces.length])).toEqual([["Take 1", 1], ["Take 2", 1], ["Take 3", 1]]);
  });

  it("goes over takes of several parts in one step", async () => {
    const verse = { start: 0, length: 96_000 };
    const chorus = { start: 192_000, length: 96_000 };
    const { song, trackId, ids } = songWithTakes([verse, { ...verse, mute: false }, chorus, chorus]);
    const h = await bootHarness({ song });
    expect(stacksOn(h, trackId)).toHaveLength(2);
    await h.controller.swipeTakes([ids[0], ids[2]], 48_000, 240_000);
    expect(h.sync.appliedBatches).toHaveLength(1);
    expect(comp(h, trackId).map(([name]) => name)).toEqual(["Take 2", "Take 1", "Take 3", "Take 4"]);
  });

  it("does not count neighbours, or an overlap of less than half", async () => {
    const loop = { length: 96_000, hash: "e".repeat(64), mute: false };
    const { song, trackId } = songWithTakes([
      { ...loop, start: 0 },
      { ...loop, start: 96_000 },
      { ...loop, start: 192_000 },
      { start: 0, length: 90_000 },
      { start: 280_000, length: 96_000 },
    ]);
    const h = await bootHarness({ song });
    expect(onlyStack(h, trackId).lanes.map((l) => l.pieces.map((p) => p.clip.name))).toEqual([["Take 1"], ["Take 4"]]);
  });

  it("keeps two copies of one clip apart after a swipe", async () => {
    const hash = "e".repeat(64);
    const twin = { start: 0, length: 192_000, hash };
    const { song, trackId, ids } = songWithTakes([twin, twin]);
    const h = await bootHarness({ song });
    await h.controller.swipeTakes([ids[0]], 48_000, 96_000);
    expect(onlyStack(h, trackId).lanes.map((l) => l.name)).toEqual(["Take 1", "Take 2"]);
    expect(comp(h, trackId).map(([name]) => name)).toEqual(["Take 2", "Take 1", "Take 2"]);
  });

  it("keeps the numbers when the oldest fragment is deleted, and renames whole takes", async () => {
    const { song, trackId, ids } = songWithTakes(loopPasses(3));
    const h = await bootHarness({ song });
    await h.controller.swipeTakes([ids[0]], 192_000, 288_000);
    h.controller.selectClip(ids[0]);
    await h.controller.deleteSelectedClips();
    const { lanes } = onlyStack(h, trackId);
    expect(lanes.map((l) => l.name)).toEqual(["Take 1", "Take 2", "Take 3"]);
    await h.controller.renameClip(lanes[0].pieces[0].clip.id, "Intro");
    expect(new Set(onlyStack(h, trackId).lanes[0].pieces.map((p) => p.clip.name))).toEqual(new Set(["Intro"]));
  });
});

describe("comping notes", () => {
  const BAR = 3_840;
  /** Four bars of eighth notes per take; each take has its own pitch. */
  function songWithNotes(count: number): { song: SongStateDto; trackId: string; ids: string[] } {
    const song = createDemoSongState();
    const track = Object.values(song.tracks).find((t) => t.name === "Guitar")!;
    track.kind = "midi";
    song.clips = {};
    const ids = Array.from({ length: count }, (_, i) => {
      const id = generateUuidV7();
      const base = { id, track_id: track.id, name: `Take ${i + 1}`, mute: i < count - 1, deleted: false };
      song.clips[id] = { ...base, kind: "midi", start: { type: "ticks", value: BAR }, length_ticks: 4 * BAR, offset_ticks: 0 };
      for (let n = 0; n < 32; n += 1) {
        const noteId = generateUuidV7();
        // Long enough to reach over the next one.
        song.notes[noteId] = { id: noteId, clip_id: id, start_tick: n * 480, length_ticks: 700, pitch: 60 + i, velocity: 90, deleted: false };
      }
      return id;
    });
    return { song, trackId: track.id, ids };
  }
  /** Pitch and start of the notes that sound. */
  function sounding(h: Harness, trackId: string): [number, number][] {
    const { song } = h.controller.getSnapshot();
    const notes = notesByClip(song);
    return Object.values(song.clips)
      .filter((c): c is Extract<ClipDto, { kind: "midi" }> => c.kind === "midi" && !c.deleted && !c.mute && c.track_id === trackId)
      .flatMap((c) =>
        (notes.get(c.id) ?? [])
          .filter((n: NoteDto) => n.start_tick >= c.offset_ticks && n.start_tick < c.offset_ticks + c.length_ticks)
          .map((n): [number, number] => [n.pitch, c.start.value + n.start_tick - c.offset_ticks]),
      )
      .sort((a, b) => a[1] - b[1]);
  }

  it("moves the notes with their fragments, without overlap, and back", async () => {
    const { song, trackId, ids } = songWithNotes(2);
    const h = await bootHarness({ song });
    const at = (tick: number) => h.crdt.tickToSample(tick);
    const before = JSON.stringify(sounding(h, trackId));
    await h.controller.swipeTakes([ids[0]], at(2 * BAR), at(3 * BAR));
    expect(h.sync.appliedBatches).toHaveLength(1);
    const pitches = sounding(h, trackId).map(([pitch]) => pitch);
    expect(pitches).toEqual([...Array(8).fill(61), ...Array(8).fill(60), ...Array(16).fill(61)]);
    await h.controller.swipeTakes([ids[1]], at(2 * BAR), at(3 * BAR));
    expect(JSON.stringify(sounding(h, trackId))).toBe(before);
    expect(Object.values(h.crdt.getSongState().clips).filter((c) => !c.deleted)).toHaveLength(2);
    await h.controller.undo();
    await h.controller.undo();
    expect(JSON.stringify(sounding(h, trackId))).toBe(before);
  });

  it("holds its invariants over many random swipes", async () => {
    for (let seed = 1; seed <= 5; seed += 1) {
      const random = randomFrom(seed);
      const { song, trackId } = songWithNotes(4);
      const h = await bootHarness({ song });
      const before = identity(onlyStack(h, trackId));
      for (let i = 0; i < 100; i += 1) {
        const batches = h.sync.appliedBatches.length;
        const lane = random(4);
        const from = random(5 * BAR);
        const start = random(3) > 0 ? from - (from % 480) : from;
        const pieces = onlyStack(h, trackId).lanes[lane].pieces;
        await h.controller.swipeTakes([pieces[0].clip.id], h.crdt.tickToSample(start), h.crdt.tickToSample(start + 1 + random(2 * BAR)));
        expect(h.sync.appliedBatches.length - batches).toBeLessThanOrEqual(1);
        const stack = onlyStack(h, trackId);
        expect(identity(stack)).toEqual(before);
        // One note at each eighth, whichever take it is from.
        expect(sounding(h, trackId).map(([, tick]) => tick)).toEqual(Array.from({ length: 32 }, (_, n) => BAR + n * 480));
        const all = stack.lanes.flatMap((l) => l.pieces);
        const audible = all.filter((p) => !p.clip.mute).sort((a, b) => a.start - b.start);
        expect(audible[0].start).toBe(BAR);
        audible.slice(1).forEach((p, k) => expect(p.start).toBe(audible[k].end));
        expect(audible.at(-1)!.end).toBe(5 * BAR);
        for (const l of stack.lanes) l.pieces.slice(1).forEach((p, k) => expect(p.clip.mute).not.toBe(l.pieces[k].clip.mute));
      }
      expect(Object.values(h.crdt.getSongState().notes).filter((n) => !n.deleted)).toHaveLength(128);
    }
  }, 30_000);

  it("refuses a swipe that does not fit in one batch", async () => {
    const { song, ids } = songWithNotes(2);
    for (let n = 0; n < 2_500; n += 1) {
      song.notes[`n${n}`] = { id: `n${n}`, clip_id: ids[0], start_tick: n * 6, length_ticks: 6, pitch: 72, velocity: 90, deleted: false };
    }
    const h = await bootHarness({ song });
    const at = (tick: number) => h.crdt.tickToSample(tick);
    await h.controller.swipeTakes([ids[0]], at(3 * BAR), at(5 * BAR));
    expect(h.sync.appliedBatches).toHaveLength(0);
    expect(h.controller.getSnapshot().notice?.text).toBe("Too many changes — swipe a shorter part");
    await h.controller.swipeTakes([ids[0]], at(4 * BAR), at(5 * BAR));
    expect(h.sync.appliedBatches).toHaveLength(1);
  });
});
