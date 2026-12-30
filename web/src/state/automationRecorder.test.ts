import { describe, expect, it } from "vitest";
import { AutomationField, MAX_WRITES_PER_BATCH, PPQ, TableId, type AutomationCurve, type PreviewTarget } from "../contracts";
import { automationTargetKey, buildAutomationIndex, evalAutomationAt } from "./automation";
import { copyAutomationPoints, copyAutomationRange, pasteAutomationWrites } from "./automationClipboard";
import {
  MAX_NEW_POINTS_PER_BATCH,
  automationLaneSpec,
  rangeEditWrites,
  type AutomationLaneSpec,
  type RangeContext,
} from "./automationRange";
import { AutomationRecorder, MAX_RIDE_SAMPLES, passEdit, type FinishedPass, type SongPosition } from "./automationRecorder";
import { THIN_EPSILON_U, thinRuns } from "./automationThinning";
import { MockCrdtEngine } from "./mockCrdtEngine";
import { createDemoSongState } from "./demoSong";
import { newAutomationPointWrites } from "./writes";
import { createParamTaper } from "../ui/tapers";
import { generateUuidV7 } from "./id";
import type { CellWriteDto } from "../contracts";

const BAR = PPQ * 4;
const at = (tick: number, pass = 0, loop: SongPosition["loop"] = null): SongPosition => ({ pass, tick, loop });

/** A song whose lanes are edited through real batches. */
function setup() {
  const crdt = new MockCrdtEngine(createDemoSongState());
  const descriptors = crdt.getBuiltinPlugins();
  const track = Object.values(crdt.getSongState().tracks).find((t) => t.name === "Drums")!;
  const eq = Object.values(crdt.getSongState().plugins).find(
    (p) => !p.deleted && descriptors.find((d) => d.uri === p.plugin_uri)?.params.some((q) => q.unit === "bool"),
  )!;
  const params = descriptors.find((d) => d.uri === eq.plugin_uri)!.params;
  const gain: PreviewTarget = { kind: "track_gain", trackId: track.id };
  const pan: PreviewTarget = { kind: "track_pan", trackId: track.id };
  const toggle: PreviewTarget = {
    kind: "plugin_param",
    pluginId: eq.id,
    paramId: params.find((p) => p.unit === "bool")!.param_id,
  };
  const freq: PreviewTarget = { kind: "plugin_param", pluginId: eq.id, paramId: params.find((p) => p.unit === "hz")!.param_id };
  const spec = (t: PreviewTarget): AutomationLaneSpec => automationLaneSpec(crdt.getSongState(), t, descriptors)!;
  const ctx = (): RangeContext => ({
    song: crdt.getSongState(),
    index: buildAutomationIndex(crdt.getSongState(), descriptors),
    tickToSample: (tick) => crdt.tickToSample(tick),
  });
  let wall = 1;
  const apply = (writes: CellWriteDto[]) =>
    crdt.applyLocalBatch({
      batch_id: generateUuidV7(),
      hlc: { wall_ms: (wall += 1), counter: 0, actor_id: "a" },
      label: "",
      assets: [],
      writes,
    });
  const draw = (t: PreviewTarget, points: Array<[tick: number, value: number, curve?: AutomationCurve]>) =>
    apply(
      points.flatMap(([tick, value, curve]) =>
        newAutomationPointWrites(generateUuidV7(), { target: spec(t).target, tick, value, curve }),
      ),
    );
  const lane = (t: PreviewTarget) => ctx().index.lanesByKey.get(spec(t).key) ?? [];
  const valueAt = (t: PreviewTarget, tick: number) => evalAutomationAt(lane(t), crdt.tickToSample(tick));
  const writesFor = (passes: FinishedPass[]) => rangeEditWrites(passes.map((p) => passEdit(p, crdt)), ctx());
  return { crdt, descriptors, gain, pan, toggle, freq, spec, ctx, apply, draw, lane, valueAt, writesFor };
}

const newPoints = (writes: readonly CellWriteDto[]) => writes.filter(([c]) => c.field_id === AutomationField.Target).length;

describe("thinning", () => {
  it("bounds the miss of playback in travel of the control, also where units are not linear", () => {
    const taper = createParamTaper({ unit: "hz", min: 20, max: 20_000, step: null } as never);
    const points = Array.from({ length: 1_000 }, (_, i) => ({ x: i, value: taper.uToValue(0.5 + 0.4 * Math.sin(i / 80)) }));
    const [keep] = thinRuns([{ points, taper }], { maxPoints: 1_000, comfortablePoints: 1_000 });
    const kept = points.filter((_, i) => keep[i]);
    expect(kept.length).toBeLessThan(120);
    let k = 0;
    for (const p of points) {
      while (kept[k + 1].x < p.x) k += 1;
      const [a, b] = [kept[k], kept[k + 1]];
      const played = a.value + ((b.value - a.value) * (p.x - a.x)) / (b.x - a.x);
      expect(Math.abs(taper.valueToU(played) - taper.valueToU(p.value))).toBeLessThanOrEqual(THIN_EPSILON_U + 1e-9);
    }
  });

  it("spends a small budget on the largest misses of all runs", () => {
    const taper = createParamTaper({ unit: "percent", min: 0, max: 1, step: null } as never);
    const wave = (depth: number) => Array.from({ length: 500 }, (_, i) => ({ x: i, value: 0.5 + depth * Math.sin(i / 5) }));
    const runs = [{ points: wave(0.4), taper }, { points: wave(0.05), taper }];
    const counts = thinRuns(runs, { maxPoints: 50, comfortablePoints: 0 }).map((k) => k.filter(Boolean).length - 2);
    expect(counts[0] + counts[1]).toBe(50);
    expect(counts[0]).toBeGreaterThan(40);
  });
});

describe("AutomationRecorder", () => {
  it("thins an 8-bar ride to at most 80 points that play back within 1.2% of the travel", () => {
    const s = setup();
    const { taper } = s.spec(s.gain);
    // Four swells, moved in whole pixels of a 120 px fader, 60 times a second.
    const rideU = (tick: number) => 0.6 + 0.18 * Math.sin((tick / (BAR * 2)) * 2 * Math.PI);
    const recorder = new AutomationRecorder();
    const end = BAR * 9;
    const moves: Array<{ tick: number; u: number }> = [];
    for (let tick = BAR; tick <= end; tick += 32) {
      const u = Math.round(rideU(tick) * 120) / 120;
      if (u === moves.at(-1)?.u) continue;
      moves.push({ tick, u });
      expect(recorder.move(s.spec(s.gain), taper.uToValue(u), at(tick), false)).toEqual([]);
    }
    const [passes, ...more] = recorder.release([s.spec(s.gain).key], at(end));
    expect(more).toEqual([]);
    const writes = s.writesFor(passes);
    expect(newPoints(writes)).toBeLessThanOrEqual(80);
    s.apply(writes);
    for (const { tick, u } of moves) {
      expect(Math.abs(taper.valueToU(s.valueAt(s.gain, tick)!) - u)).toBeLessThanOrEqual(0.0121);
    }
  });

  it("holds the old curve up to the punch-in, and is back on it 100 ms after the punch-out", () => {
    const s = setup();
    s.draw(s.gain, [[0, -12], [BAR, -6], [BAR * 2, 0], [BAR * 3, -3]]);
    const before = s.lane(s.gain);
    const recorder = new AutomationRecorder();
    const [start, end] = [BAR / 2, BAR * 2 - 50];
    recorder.move(s.spec(s.gain), -30, at(start), false);
    const [passes] = recorder.release([s.spec(s.gain).key], at(end));
    s.apply(s.writesFor(passes));

    const oldAt = (tick: number) => evalAutomationAt(before, s.crdt.tickToSample(tick))!;
    const back = s.crdt.sampleToTick(s.crdt.tickToSample(end) + 4_800);
    expect(back - end).toBeCloseTo(192, 0); // 100 ms at 120 BPM
    for (const tick of [0, 100, start - 1, back, back + 500, BAR * 3, BAR * 4]) {
      expect(s.valueAt(s.gain, tick)).toBeCloseTo(oldAt(tick), 2);
    }
    expect(s.lane(s.gain).some((p) => p.tick === start - 1)).toBe(true);
    for (const tick of [start, start + 700, end]) expect(s.valueAt(s.gain, tick)).toBe(-30);
    // On the way back, neither here nor there.
    const mid = s.valueAt(s.gain, end + 96)!;
    expect(mid).toBeGreaterThan(-30);
    expect(mid).toBeLessThan(oldAt(back));
    // The points at bars 1 and 2 are replaced; those outside are the same ones.
    const ids = new Set(s.lane(s.gain).map((p) => p.id));
    expect(before.map((p) => ids.has(p.id))).toEqual([true, false, false, true]);
  });

  it("returns to the static value on a lane that had no points", () => {
    const s = setup();
    const recorder = new AutomationRecorder();
    const { staticValue, key } = s.spec(s.gain);
    recorder.move(s.spec(s.gain), -20, at(BAR), false);
    s.apply(s.writesFor(recorder.release([key], at(BAR * 2))[0]));
    expect(s.valueAt(s.gain, 0)).toBe(Math.fround(staticValue));
    expect(s.valueAt(s.gain, BAR - 1)).toBe(Math.fround(staticValue));
    expect(s.valueAt(s.gain, BAR)).toBe(-20);
    expect(s.valueAt(s.gain, BAR * 4)).toBe(Math.fround(staticValue));
  });

  it("keeps the shape of a curved segment that a pass cuts in two", () => {
    const s = setup();
    s.draw(s.gain, [[0, -40, "exponential"], [BAR * 4, 0]]);
    const before = s.lane(s.gain);
    const { taper, key } = s.spec(s.gain);
    const recorder = new AutomationRecorder();
    recorder.move(s.spec(s.gain), -60, at(BAR * 2), false);
    s.apply(s.writesFor(recorder.release([key], at(BAR * 2 + PPQ))[0]));
    const back = s.crdt.sampleToTick(s.crdt.tickToSample(BAR * 2 + PPQ) + 4_800);
    for (let tick = 0; tick <= BAR * 4; tick += 60) {
      if (tick >= BAR * 2 && tick < back) continue;
      const old = evalAutomationAt(before, s.crdt.tickToSample(tick))!;
      expect(Math.abs(taper.valueToU(s.valueAt(s.gain, tick)!) - taper.valueToU(old))).toBeLessThan(0.015);
    }
  });

  it("does not turn a rest into a glide", () => {
    const s = setup();
    const recorder = new AutomationRecorder();
    const lane = s.spec(s.pan);
    recorder.move(lane, -0.5, at(0), false);
    recorder.move(lane, 0.5, at(BAR), false);
    s.apply(s.writesFor(recorder.release([lane.key], at(BAR * 2))[0]));
    expect(s.valueAt(s.pan, BAR - 100)).toBe(-0.5);
    expect(s.valueAt(s.pan, BAR)).toBe(0.5);
  });

  it("writes exact steps for switches", () => {
    const s = setup();
    const recorder = new AutomationRecorder();
    const lane = s.spec(s.toggle);
    const off = lane.staticValue;
    const on = 1 - off;
    recorder.move(lane, on, at(1_000), false);
    recorder.move(lane, on, at(1_500), false);
    recorder.move(lane, off, at(2_000), false);
    recorder.move(lane, on, at(2_001), false);
    s.apply(s.writesFor(recorder.release([lane.key], at(3_000))[0]));
    expect(s.lane(s.toggle).every((p) => p.curve === "step")).toBe(true);
    expect([0, 999, 1_000, 1_999, 2_000, 2_001, 3_000, 3_001, 9_000].map((t) => s.valueAt(s.toggle, t))).toEqual([
      off, off, on, on, off, on, on, off, off,
    ]);
  });

  it("ends a pass at the loop end and starts the next one while the control is held", () => {
    const s = setup();
    const loop = { startTick: BAR, endTick: BAR * 2 };
    const recorder = new AutomationRecorder();
    const lane = s.spec(s.gain);
    s.draw(s.gain, [[0, -3]]);
    recorder.move(lane, -10, at(BAR + 500, 0, loop), false);
    const [first] = recorder.advance(at(BAR + 20, 1, loop));
    expect(first).toMatchObject([{ startTick: BAR + 500, endTick: BAR * 2 - 1, limitTick: BAR * 2 }]);
    s.apply(s.writesFor(first));
    expect(s.valueAt(s.gain, BAR * 2 - 1)).toBe(-10);
    expect(s.valueAt(s.gain, BAR * 2)).toBe(-3); // never heard, so never changed
    const [second] = recorder.release([lane.key], at(BAR + 100, 1, loop));
    expect(second).toMatchObject([{ startTick: BAR, endTick: BAR + 100 }]);
    s.apply(s.writesFor(second));
    expect(s.valueAt(s.gain, BAR - 1)).toBe(-3);
    expect(s.valueAt(s.gain, BAR)).toBe(-10);
    expect(s.valueAt(s.gain, BAR + 400)).toBe(-3); // between both passes
    expect(s.valueAt(s.gain, BAR + 600)).toBe(-10);
  });

  it("latches until the wrap, and stands in for passes that nobody saw go by", () => {
    const s = setup();
    const loop = { startTick: 0, endTick: BAR };
    const recorder = new AutomationRecorder();
    const [gain, pan] = [s.spec(s.gain), s.spec(s.pan)];
    recorder.move(gain, -10, at(100, 0, loop), true);
    recorder.move(pan, 0.5, at(200, 0, loop), true);
    expect(recorder.release([gain.key], at(300, 0, loop))).toEqual([]);
    expect(recorder.rides.size).toBe(2);
    const groups = recorder.advance(at(50, 5, loop));
    // Pan is held: one more pass over the whole loop. Gain was only latched.
    expect(groups.map((g) => g.map((p) => [p.lane.key, p.startTick, p.endTick]))).toEqual([
      [[gain.key, 100, BAR - 1], [pan.key, 200, BAR - 1]],
      [[pan.key, 0, BAR - 1]],
    ]);
    expect([...recorder.rides.keys()]).toEqual([pan.key]);
  });

  it("bounds its memory, and still ends where the hand did", () => {
    const s = setup();
    const recorder = new AutomationRecorder();
    const lane = s.spec(s.gain);
    const { taper } = lane;
    for (let i = 0; i < 40_000; i += 1) {
      recorder.move(lane, taper.uToValue(0.5 + 0.3 * Math.sin(i / 300)), at(i * 3), false);
      if (i % 1_000 === 0) expect(recorder.rides.get(lane.key)!.samples.length).toBeLessThanOrEqual(MAX_RIDE_SAMPLES);
    }
    const ride = recorder.rides.values().next().value!;
    expect(ride.samples[0].tick).toBe(0);
    expect(ride.samples.at(-1)!.tick).toBe(39_999 * 3);
  });

  it("raises epsilon so that a pass over many old points is still one batch", () => {
    const s = setup();
    const lane = s.spec(s.gain);
    for (let i = 0; i < 4; i += 1) {
      s.draw(s.gain, Array.from({ length: 200 }, (_, k) => [(i * 200 + k) * 20 + 10, -10 - (k % 7)] as [number, number]));
    }
    const ride = () => {
      const recorder = new AutomationRecorder();
      for (let tick = 0; tick < 800 * 20; tick += 20) {
        recorder.move(lane, lane.taper.uToValue(0.5 + 0.4 * Math.sin(tick * 0.7)), at(tick), false);
      }
      return recorder.release([lane.key], at(800 * 20))[0];
    };
    const writes = s.writesFor(ride());
    expect(writes.length).toBeLessThanOrEqual(MAX_WRITES_PER_BATCH);
    expect(writes.length - newPoints(writes) * 5).toBe(800);
    expect(newPoints(writes)).toBeGreaterThan(30);
    s.apply(writes);
    // With nothing to delete there is room for more, but never above the limit.
    expect(newPoints(setup().writesFor(ride()))).toBeLessThanOrEqual(MAX_NEW_POINTS_PER_BATCH);
  });

  it("writes several targets into one budget", () => {
    const s = setup();
    const recorder = new AutomationRecorder();
    const lanes = [s.spec(s.gain), s.spec(s.pan), s.spec(s.freq)];
    for (let tick = 0; tick < 6_000; tick += 10) {
      lanes.forEach((l, i) => recorder.move(l, l.taper.uToValue(0.5 + 0.4 * Math.sin(tick / (30 + i * 10))), at(tick), true));
    }
    const writes = s.writesFor(recorder.finish(lanes.map((l) => l.key), at(6_000)));
    expect(newPoints(writes)).toBe(MAX_NEW_POINTS_PER_BATCH);
    s.apply(writes);
    for (const t of [s.gain, s.pan, s.freq]) expect(s.lane(t).length).toBeGreaterThan(10);
  });
});

describe("automation clipboard", () => {
  it("pastes the range that the selected points span, and leaves the curve around it", () => {
    const s = setup();
    s.draw(s.gain, [[0, -6], [1_000, -20], [2_000, -10, "smooth"], [3_000, -6], [20_000, -6]]);
    const ids = new Set(s.lane(s.gain).slice(1, 4).map((p) => p.id));
    const copied = copyAutomationPoints(ids, s.ctx(), s.descriptors)!;
    expect(copied.lengthTicks).toBe(2_000);
    s.apply(pasteAutomationWrites(copied, 10_000, s.ctx(), s.descriptors));
    for (const tick of [0, 500, 1_000, 1_700, 2_000]) {
      expect(s.valueAt(s.gain, 10_000 + tick)).toBeCloseTo(s.valueAt(s.gain, 1_000 + tick)!, 4);
    }
    expect(s.valueAt(s.gain, 9_999)).toBe(-6);
    expect(s.valueAt(s.gain, 12_001)).toBe(-6);
  });

  it("copies between points, also inside a curved segment, and drops what the paste covers", () => {
    const s = setup();
    s.draw(s.gain, [[0, -40, "exponential"], [4_000, 0]]);
    const copied = copyAutomationRange([s.gain], 1_000, 3_000, s.ctx(), s.descriptors)!;
    const expected = [1_000, 1_500, 2_400, 3_000].map((t) => s.valueAt(s.gain, t)!);
    s.draw(s.gain, [[9_000, -3], [9_500, -3]]);
    s.apply(pasteAutomationWrites(copied, 8_000, s.ctx(), s.descriptors));
    [8_000, 8_500, 9_400, 10_000].forEach((t, i) => expect(s.valueAt(s.gain, t)).toBeCloseTo(expected[i], 1));
  });

  it("pastes one point as a point, and onto another scale at the same height", () => {
    const s = setup();
    s.draw(s.gain, [[960, 0]]);
    const copied = copyAutomationPoints(new Set([s.lane(s.gain)[0].id]), s.ctx(), s.descriptors)!;
    const writes = pasteAutomationWrites(copied, 5_000, s.ctx(), s.descriptors, s.pan);
    s.apply(writes);
    expect(s.lane(s.pan).map((p) => [p.tick, p.value])).toEqual([[0, Math.fround(s.spec(s.pan).staticValue)], [5_000, 0.5]]);
    expect(writes.every(([c]) => c.table === TableId.Automation)).toBe(true);
    expect(automationTargetKey(s.spec(s.pan).target)).toBe(s.spec(s.pan).key);
  });
});
