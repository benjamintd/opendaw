import { describe, expect, it } from "vitest";
import { AutomationField, PPQ, TableId, type AutomationCurve } from "../contracts";
import {
  automationTargetKey,
  buildAutomationIndex,
  evalAutomationAt,
  trackAutomationTargets,
  type CompiledAutomationPoint,
} from "./automation";
import { CURVES } from "./curves";
import { bootHarness } from "./testHarness";

describe("Automation indexing, evaluation, and controller mutations (PRD 0012 Phase 1)", () => {
  it("evaluates linear and step segments identically to daw-dsp physical-space interpolation", () => {
    const pts: CompiledAutomationPoint[] = [
      { id: "00000000-0000-7000-8000-000000000001", tick: 0, sample: 0, value: -12, curve: "linear" },
      { id: "00000000-0000-7000-8000-000000000002", tick: PPQ, sample: 24_000, value: 0, curve: "step" },
      { id: "00000000-0000-7000-8000-000000000003", tick: PPQ * 2, sample: 48_000, value: -6, curve: "linear" },
    ];
    expect(evalAutomationAt([], 1000)).toBeNull();
    expect(evalAutomationAt(pts, 0)).toBe(-12);
    expect(evalAutomationAt(pts, 12_000)).toBeCloseTo(-6, 5);
    // Step segment holds 0 until sample 48_000
    expect(evalAutomationAt(pts, 24_000)).toBe(0);
    expect(evalAutomationAt(pts, 47_999)).toBe(0);
    expect(evalAutomationAt(pts, 48_000)).toBe(-6);
    expect(evalAutomationAt(pts, 99_999)).toBe(-6);
  });

  it("follows the curved shapes, and stores each of them", async () => {
    const at = (curve: AutomationCurve, sample: number) =>
      evalAutomationAt(
        [
          { id: "00000000-0000-7000-8000-000000000001", tick: 0, sample: 0, value: 0, curve },
          { id: "00000000-0000-7000-8000-000000000002", tick: PPQ, sample: 1_000, value: 8, curve: "step" },
        ],
        sample,
      );
    expect(at("exponential", 500)).toBe(1);
    expect(at("logarithmic", 500)).toBe(7);
    expect(at("smooth", 500)).toBe(4);
    expect(at("smooth", 250)).toBe(1.25);

    const { controller, track } = await bootHarness();
    const target = { type: "track_gain" as const, value: track("Drums").id };
    await controller.addAutomationPoint(target, 960, -6);
    const id = Object.values(controller.getSnapshot().song.automation_points).find((p) => p.tick === 960)!.id;
    for (const { curve } of CURVES) {
      await controller.setAutomationCurve([id], curve);
      expect(controller.getSnapshot().song.automation_points[id].curve).toBe(curve);
    }
  });

  it("deduplicates same-tick points by highest EntityId and clamps values to domain", async () => {
    const { controller, track } = await bootHarness();
    const drums = track("Drums");
    const song = structuredClone(controller.getSnapshot().song);
    const target = { type: "track_gain" as const, value: drums.id };
    song.automation_points["00000000-0000-7000-8000-000000000001"] = {
      id: "00000000-0000-7000-8000-000000000001",
      target,
      tick: 960,
      value: -20,
      curve: "linear",
      deleted: false,
    };
    song.automation_points["00000000-0000-7000-8000-000000000009"] = {
      id: "00000000-0000-7000-8000-000000000009",
      target,
      tick: 960,
      value: 99, // out of domain -> clamps to +12 dB
      curve: "step",
      deleted: false,
    };
    const idx = buildAutomationIndex(song, controller.crdt.getBuiltinPlugins());
    const lane = idx.lanesByKey.get(automationTargetKey(target));
    expect(lane).toHaveLength(1);
    expect(lane![0].id).toBe("00000000-0000-7000-8000-000000000009");
    expect(lane![0].value).toBe(12);
    expect(lane![0].curve).toBe("step");
  });

  it("orders active lanes first and omits Sends on Master", async () => {
    const { controller, track } = await bootHarness();
    const drums = track("Drums");
    const master = track("Master");
    const panTarget = { type: "track_pan" as const, value: drums.id };
    await controller.addAutomationPoint(panTarget, 0, 0.5);

    const snap = controller.getSnapshot();
    const idx = controller.getAutomationIndex();
    const drumsTargets = trackAutomationTargets(snap.song, drums.id, controller.crdt.getBuiltinPlugins(), idx.automatedKeys);
    expect(drumsTargets[0].label).toBe("Pan");
    expect(drumsTargets[0].hasPoints).toBe(true);
    expect(drumsTargets[1].label).toBe("Gain");

    const masterTargets = trackAutomationTargets(snap.song, master.id, controller.crdt.getBuiltinPlugins(), idx.automatedKeys);
    expect(masterTargets.some((t) => t.target.type === "route_gain")).toBe(false);
    expect(masterTargets[0].label).toBe("Gain");
  });

  it("anchors tick 0 on first insert, tombstones same-tick collisions, and enforces selection mutual exclusion", async () => {
    const { controller, sync, track } = await bootHarness();
    const drums = track("Drums");
    const target = { type: "track_gain" as const, value: drums.id };

    const firstClip = Object.values(controller.getSnapshot().song.clips).find((c) => !c.deleted);
    if (firstClip) controller.selectClip(firstClip.id);
    expect(controller.getSnapshot().selectedClipIds.size).toBe(firstClip ? 1 : 0);

    // First point past tick 0 anchors tick 0 at static value in the same single batch.
    const ptId = await controller.addAutomationPoint(target, PPQ * 2, -6);
    expect(ptId).not.toBeNull();
    expect(sync.appliedBatches).toHaveLength(1);
    expect(controller.getSnapshot().selectedAutomationIds.has(ptId!)).toBe(true);
    expect(controller.getSnapshot().selectedClipIds.size).toBe(0);

    const lane = controller.getAutomationIndex().lanesByKey.get(automationTargetKey(target))!;
    expect(lane.map((p) => p.tick)).toEqual([0, PPQ * 2]);
    expect(lane[1].value).toBe(-6);

    // Moving point 1 onto tick 0 tombstones the anchor in the same atomic batch.
    await controller.moveAutomationPoints(target, [{ id: ptId!, tick: 0, value: -3 }]);
    const afterMove = controller.getAutomationIndex().lanesByKey.get(automationTargetKey(target))!;
    expect(afterMove).toHaveLength(1);
    expect(afterMove[0].id).toBe(ptId);
    expect(afterMove[0].value).toBe(-3);

    // Curve toggle + delete
    await controller.setAutomationCurve([ptId!], "step");
    expect(controller.getSnapshot().song.automation_points[ptId!].curve).toBe("step");
    await controller.deleteAutomationPoints([ptId!]);
    expect(controller.getAutomationIndex().lanesByKey.has(automationTargetKey(target))).toBe(false);
    const deleteWrites = sync.appliedBatches.at(-1)!.writes;
    expect(deleteWrites).toEqual([
      [{ table: TableId.Automation, entity_id: ptId, field_id: AutomationField.Deleted }, { type: "bool", value: true }],
    ]);
  });

  it("drives 60 Hz preview subscribers during readback and yields during active local drag", async () => {
    const { controller, track } = await bootHarness();
    const drums = track("Drums");
    const target = { type: "track_gain" as const, value: drums.id };
    const preview = { kind: "track_gain" as const, trackId: drums.id };

    await controller.addAutomationPoint(target, 0, -12);
    await controller.addAutomationPoint(target, PPQ * 2, 0);

    const seen: number[] = [];
    controller.subscribePreviewTarget(preview, (v) => seen.push(v));

    const midSample = controller.crdt.tickToSample(PPQ);
    controller.tickAutomationReadback(midSample);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBeCloseTo(-6, 4);

    // Same sample does not re-emit redundant DOM updates.
    controller.tickAutomationReadback(midSample);
    expect(seen).toHaveLength(1);

    // Active local drag takes precedence over automation readback.
    controller.beginParamDrag(preview);
    controller.tickAutomationReadback(controller.crdt.tickToSample(PPQ * 2));
    expect(seen).toHaveLength(1);
    await controller.endParamDrag(preview);
    controller.tickAutomationReadback(controller.crdt.tickToSample(PPQ * 2));
    expect(seen.at(-1)).toBeCloseTo(0, 4);
  });

  it("allows viewer to toggle automation view and switch lanes, but blocks edits", async () => {
    const { controller, sync, track } = await bootHarness({ sync: { role: "viewer" } });
    const drums = track("Drums");
    controller.toggleAutomationView();
    expect(controller.getSnapshot().automationViewOpen).toBe(true);
    controller.setTrackAutomationLane(drums.id, `track_pan:${drums.id}`);
    expect(controller.getSnapshot().automationLaneByTrack[drums.id]).toBe(`track_pan:${drums.id}`);

    const created = await controller.addAutomationPoint({ type: "track_gain", value: drums.id }, 0, -6);
    expect(created).toBeNull();
    expect(sync.appliedBatches).toHaveLength(0);
  });

  it("gives PIANO_KEYS.KeyA precedence over Automation toggle when computer keys are active on a MIDI track", async () => {
    const { controller } = await bootHarness();
    await controller.addTrack("synth");
    controller.noteInput.toggleKeys();
    expect(controller.getSnapshot().keysEnabled).toBe(true);

    const consumed = controller.noteInput.keyDown({
      code: "KeyA",
      timeStamp: 10,
      repeat: false,
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
    });
    expect(consumed).toBe(true);
    expect(controller.getSnapshot().automationViewOpen).toBe(false);
  });
});
