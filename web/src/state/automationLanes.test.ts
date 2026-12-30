import { describe, expect, it } from "vitest";
import { previewTargetKey, type PreviewTarget } from "../contracts";
import { previewToAutomationTarget } from "./automation";
import { orderedTracks } from "./tracks";
import { bootHarness } from "./testHarness";

async function boot(opts?: Parameters<typeof bootHarness>[0]) {
  const h = await bootHarness(opts);
  const { controller } = h;
  const drums = h.track("Drums").id;
  const eq = Object.values(controller.getSnapshot().song.plugins).find((p) => p.track_id === drums)!;
  const gain: PreviewTarget = { kind: "track_gain", trackId: drums };
  const pan: PreviewTarget = { kind: "track_pan", trackId: drums };
  const param = (paramId: number): PreviewTarget => ({ kind: "plugin_param", pluginId: eq.id, paramId });
  const labels = (trackId = drums) => controller.getSnapshot().automationLanes.get(trackId)?.map((l) => l.label);
  const automate = (target: PreviewTarget, tick = 960, value = 0) =>
    controller.addAutomationPoint(previewToAutomationTarget(target), tick, value);
  const live = () => Object.values(controller.getSnapshot().song.automation_points).filter((p) => !p.deleted);
  return { ...h, drums, eq, gain, pan, param, labels, automate, live };
}

describe("automation lanes", () => {
  it("opens with the automated parameters, or with gain", async () => {
    const m = await boot();
    m.controller.toggleAutomationLanes(m.drums);
    expect(m.labels()).toEqual(["Gain"]);
    expect(m.controller.getSnapshot().automationLanes.size).toBe(1); // no other track

    // A point from anywhere brings its lane, such as from an agent.
    await m.automate(m.pan);
    expect(m.labels()).toEqual(["Pan"]);
    m.controller.toggleAutomationLanes(m.drums);
    expect(m.labels()).toBeUndefined();
  });

  it("stacks lanes, swaps one, and hides one without its points", async () => {
    const m = await boot();
    const { controller, drums } = m;
    controller.toggleAutomationLanes(drums);
    expect(controller.showAutomationLane(m.param(1))).toBe(true);
    expect(controller.showAutomationLane(m.pan)).toBe(true);
    const [gain, eq, pan] = m.labels()!;
    expect([gain, pan]).toEqual(["Gain", "Pan"]);
    expect(eq).toBe("4-Band EQ: High-Pass On");
    expect(controller.getSnapshot()).toMatchObject({
      focusedAutomationLane: previewTargetKey(m.pan),
      revealedAutomationLane: { key: previewTargetKey(m.pan) },
      selectedTrackId: drums,
    });

    controller.replaceAutomationLane(drums, previewTargetKey(m.param(1)), previewTargetKey(m.param(2)));
    expect(m.labels()).toHaveLength(3);
    expect(controller.getSnapshot().automationLanes.get(drums)![1].key).toBe(previewTargetKey(m.param(2)));

    await m.automate(m.pan);
    expect(controller.getSnapshot().selectedAutomationIds.size).toBe(1);
    controller.hideAutomationLane(drums, previewTargetKey(m.pan));
    expect(m.labels()).not.toContain("Pan");
    expect(m.live()).toHaveLength(2);
    expect(controller.getSnapshot().selectedAutomationIds.size).toBe(0); // Delete would reach it unseen.
    controller.toggleAutomationLanes(drums);
    controller.toggleAutomationLanes(drums);
    expect(m.labels()).not.toContain("Pan");
    controller.showAutomationLane(m.pan);
    expect(m.labels()!.at(-1)).toBe("Pan");
  });

  it("closes with the last lane, and starts over", async () => {
    const m = await boot();
    await m.automate(m.pan);
    m.controller.toggleAutomationLanes(m.drums);
    m.controller.hideAutomationLane(m.drums, previewTargetKey(m.pan));
    expect(m.labels()).toBeUndefined();
    m.controller.toggleAutomationLanes(m.drums);
    expect(m.labels()).toEqual(["Pan"]);
  });

  it("shows one lane alone when it is asked for on a closed track", async () => {
    const m = await boot();
    m.controller.showAutomationLane(m.pan);
    expect(m.labels()).toEqual(["Pan"]);
  });

  it("opens every track, and closes them all if any is open", async () => {
    const m = await boot();
    const all = orderedTracks(m.controller.getSnapshot().song).map((t) => t.id);
    m.controller.toggleAllAutomationLanes();
    expect([...m.controller.getSnapshot().automationLanes.keys()]).toEqual(all); // with Master
    m.controller.setAutomationLanesOpen(m.drums, false);
    m.controller.toggleAllAutomationLanes();
    expect(m.controller.getSnapshot().automationLanes.size).toBe(0);
  });

  it("clears a parameter in one undo step, and keeps its lane", async () => {
    const m = await boot();
    await m.automate(m.pan);
    await m.automate(m.pan, 1_920, 0.5);
    await m.automate(m.gain);
    m.controller.toggleAutomationLanes(m.drums);
    const before = m.sync.appliedBatches.length;
    await m.controller.clearAutomation(m.pan);
    expect(m.sync.appliedBatches).toHaveLength(before + 1);
    expect(m.sync.appliedBatches.at(-1)!.label).toBe("Clear automation");
    expect(m.live().map((p) => p.target.type)).toEqual(["track_gain", "track_gain"]);
    expect(m.labels()).toEqual(["Gain", "Pan"]);
    await m.controller.undo();
    expect(m.live()).toHaveLength(5);
  });

  it("drops the lane of a removed plugin, and brings it back on undo", async () => {
    const m = await boot();
    m.controller.showAutomationLane(m.param(1));
    const [label] = m.labels()!;
    await m.controller.removePlugin(m.eq.id);
    expect(m.labels()).toEqual(["Gain"]);
    expect(m.controller.showAutomationLane(m.param(1))).toBe(false);
    await m.controller.undo();
    expect(m.labels()).toEqual([label]);
  });

  it("lets a listener look, not write", async () => {
    const m = await boot({ sync: { role: "viewer" } });
    expect(m.controller.showAutomationLane(m.pan)).toBe(true);
    expect(m.labels()).toEqual(["Pan"]);
    await m.controller.clearAutomation(m.pan);
    expect(m.sync.appliedBatches).toHaveLength(0);
  });
});
