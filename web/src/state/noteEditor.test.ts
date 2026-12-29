import { describe, expect, it } from "vitest";
import { PPQ } from "../contracts";
import { quantizedStart, trackNotes } from "./notes";
import { bootHarness } from "./testHarness";

const BAR = 4 * PPQ;
const SIXTEENTH = PPQ / 4;

async function editing(kind: "synth" | "drums" = "synth") {
  const h = await bootHarness();
  await h.controller.addTrack(kind);
  h.controller.setSnapGrid("1/16");
  const trackId = h.controller.getSnapshot().selectedTrackId!;
  const content = () => trackNotes(h.crdt.getSongState(), trackId, h.crdt);
  const shape = () =>
    content()
      .notes.map((n) => [n.startTick, n.note.length_ticks, n.note.pitch, n.note.velocity])
      .sort((a, b) => a[0] - b[0] || a[2] - b[2]);
  return { ...h, editor: h.controller.noteEditor, trackId, content, shape };
}

describe("note editing (ADR 0009 §2.6)", () => {
  it("adds a note on the grid, with a one-bar clip where there is none", async () => {
    const h = await editing();
    const id = await h.editor.addNote(h.trackId, BAR + 500, 60);
    expect(h.shape()).toEqual([[BAR + 480, SIXTEENTH, 60, 100]]);
    expect(h.content().clips.map((c) => [c.startTick, c.endTick])).toEqual([[BAR, 2 * BAR]]);
    expect(h.controller.getSnapshot().selectedNoteIds).toEqual(new Set([id]));
    await h.editor.addNote(h.trackId, BAR + 1000, 62);
    expect(h.content().clips).toHaveLength(1);
    await h.controller.undo();
    await h.controller.undo();
    expect(h.content().clips).toHaveLength(0);
  });

  it("fits a new clip between its neighbours", async () => {
    const h = await editing();
    await h.editor.addClip(h.trackId, 0);
    await h.controller.resizeMidiClip(h.content().clips[0].clip.id, PPQ);
    await h.editor.addClip(h.trackId, 2 * PPQ);
    expect(h.content().clips.map((c) => [c.startTick, c.endTick])).toEqual([[0, PPQ], [PPQ, BAR]]);
  });

  it("moves, copies, resizes and deletes, and stays inside the clip", async () => {
    const h = await editing();
    await h.editor.addNote(h.trackId, 0, 60);
    await h.editor.shift(h.editor.selected(), PPQ, 2);
    expect(h.shape()).toEqual([[PPQ, SIXTEENTH, 62, 100]]);
    await h.editor.shift(h.editor.selected(), -BAR, 100);
    expect(h.shape()).toEqual([[0, SIXTEENTH, 127, 100]]);
    await h.editor.shift(h.editor.selected(), PPQ, -67, true);
    expect(h.shape()).toEqual([[0, SIXTEENTH, 127, 100], [PPQ, SIXTEENTH, 60, 100]]);
    expect(h.editor.selected().map((p) => p.note.pitch)).toEqual([60]);
    await h.editor.resize(h.editor.selected(), PPQ);
    expect(h.shape()[1]).toEqual([PPQ, PPQ + SIXTEENTH, 60, 100]);
    await h.editor.delete();
    expect(h.shape()).toHaveLength(1);
    expect(h.controller.getSnapshot().selectedNoteIds.size).toBe(0);
  });

  it("keeps drum notes on the pads", async () => {
    const h = await editing("drums");
    await h.editor.addNote(h.trackId, 0, 38);
    await h.editor.transpose(12);
    expect(h.shape()[0][2]).toBe(50);
    await h.editor.transpose(12);
    expect(h.shape()[0][2]).toBe(51);
  });

  it("quantizes by strength, and never out of the clip", async () => {
    const h = await editing();
    h.controller.setSnapGrid("off");
    await h.editor.addNote(h.trackId, 260, 60);
    await h.editor.addNote(h.trackId, BAR - 20, 62);
    h.editor.selectAll();
    h.controller.setSnapGrid("1/16");
    h.editor.setQuantizeStrength(50);
    await h.editor.quantize();
    expect(h.shape().map((n) => n[0])).toEqual([250, BAR - 130]);
    h.editor.setQuantizeStrength(100);
    await h.editor.quantize();
    expect(h.shape().map((n) => n[0])).toEqual([240, BAR - 240]);
    const [note] = h.content().notes;
    // No grid line inside the clip: the note stays.
    const home = { ...note.home, startTick: 10, endTick: 200 };
    expect(quantizedStart({ ...note, home, startTick: 50 }, 960, 1)).toBe(50);
  });

  it("applies quantize to a selected clip when no note is selected", async () => {
    const h = await editing();
    h.controller.setSnapGrid("off");
    await h.editor.addNote(h.trackId, 260, 60);
    h.controller.setSnapGrid("1/16");
    h.controller.selectClip(h.content().clips[0].clip.id);
    expect(h.editor.selected()).toEqual([]);
    await h.editor.quantize();
    expect(h.shape()[0][0]).toBe(240);
  });

  it("sets velocities in one undo step", async () => {
    const h = await editing();
    await h.editor.addNote(h.trackId, 0, 60);
    const [note] = h.editor.selected();
    await h.editor.setVelocities(new Map([[note.note.id, 33]]), [note]);
    expect(h.shape()[0][3]).toBe(33);
    await h.controller.undo();
    expect(h.shape()[0][3]).toBe(100);
  });
});
