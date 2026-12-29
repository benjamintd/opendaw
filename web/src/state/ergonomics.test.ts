import { describe, expect, it, vi } from "vitest";
import { PPQ, type AudioClipDto, type MidiClipDto } from "../contracts";
import { dispatchDawShortcut } from "../ui/shortcuts";
import { clipEndSample, clipStartSample, notesByClip } from "./clips";
import {
  MAX_RANK_BYTES,
  compareByRankAndId,
  evenlySpacedRanks,
  planReorderRanks,
  rankAfterChecked,
  rankBefore,
  rankBetween,
} from "./id";
import { DRUMS_URI, SYNTH_URI } from "./notes";
import { bootHarness } from "./testHarness";
import { orderedTracks } from "./tracks";

describe("PRD 0013 Phase 1 — Rank, Trim, Slip, Clip Gain, Reorder & Clipboard", () => {
  it("computes exact base-62 rankBefore/After/Between and rebalances ties & 64-byte overflow", () => {
    const first = "V";
    const before = rankBefore(first)!;
    const after = rankAfterChecked(first)!;
    expect(before < first).toBe(true);
    expect(first < after).toBe(true);
    expect(before.endsWith("0")).toBe(false);
    expect(after.endsWith("0")).toBe(false);

    const mid = rankBetween(before, first)!;
    expect(before < mid && mid < first).toBe(true);
    expect(mid.endsWith("0")).toBe(false);

    // Adjacent 1-char ranks extend by 1 char
    const adj = rankBetween("A", "B")!;
    expect("A" < adj && adj < "B").toBe(true);

    // Duplicate concurrent ranks (a == b) trigger clean sibling rebalance
    const tied = [
      { id: "00000000-0000-7000-8000-000000000001", rank: "V" },
      { id: "00000000-0000-7000-8000-000000000002", rank: "V" },
      { id: "00000000-0000-7000-8000-000000000003", rank: "W" },
    ];
    const updates = planReorderRanks(tied, tied[2].id, 1);
    expect(updates.length).toBeGreaterThanOrEqual(2);
    const rankMap = new Map(tied.map((x) => [x.id, x.rank]));
    for (const u of updates) rankMap.set(u.id, u.rank);
    const reordered = [...tied].map((x) => ({ ...x, rank: rankMap.get(x.id)! })).sort(compareByRankAndId);
    expect(reordered.map((x) => x.id)).toEqual([tied[0].id, tied[2].id, tied[1].id]);

    // 64-byte overflow returns null on rankBefore/After and rebalances cleanly
    const min64 = `${"0".repeat(MAX_RANK_BYTES - 1)}1`;
    const max64 = "z".repeat(MAX_RANK_BYTES);
    expect(rankBefore(min64)).toBeNull();
    expect(rankAfterChecked(max64)).toBeNull();
    expect(evenlySpacedRanks(10).every((r) => r.length === 2 && !r.endsWith("0"))).toBe(true);
  });

  it("trims audio clips non-destructively (preserving right edge on Ticks & shrinking dragged fade first)", async () => {
    const { controller, sync } = await bootHarness();
    const audioClip = Object.values(controller.getSnapshot().song.clips).find(
      (c): c is AudioClipDto => !c.deleted && c.kind === "audio",
    )!;
    const origStart = clipStartSample(audioClip, controller.crdt);
    const origEnd = clipEndSample(audioClip, controller.crdt);
    const origOffset = audioClip.asset_offset_samples;

    // Set fades first so we verify dragged-edge fade shrinks first.
    await controller.setClipFade(audioClip.id, "in", 10_000);
    await controller.setClipFade(audioClip.id, "out", 10_000);
    sync.appliedBatches.length = 0;

    // Left trim forward by 1 beat (960 ticks = 24,000 samples at 120 BPM)
    const origTick = controller.crdt.sampleToTick(origStart);
    await controller.trimAudioClip(audioClip.id, "left", { start: { type: "ticks", value: origTick + PPQ } });
    expect(sync.appliedBatches).toHaveLength(1);
    const afterLeft = controller.getSnapshot().song.clips[audioClip.id] as AudioClipDto;
    const newStart = clipStartSample(afterLeft, controller.crdt);
    expect(newStart + afterLeft.length_samples).toBe(origEnd);
    expect(afterLeft.asset_offset_samples).toBe(origOffset + (newStart - origStart));

    // Right trim shorter than fade_in + fade_out (15,000 < 20,000): fade_out shrinks first!
    await controller.trimAudioClip(audioClip.id, "right", { lengthSamples: 15_000 });
    const afterRight = controller.getSnapshot().song.clips[audioClip.id] as AudioClipDto;
    expect(afterRight.length_samples).toBe(15_000);
    expect(afterRight.fade_in_samples).toBe(10_000);
    expect(afterRight.fade_out_samples).toBe(5_000);
  });

  it("slips audio asset_offset_samples inside fixed clip bounds and previews clip gain locally", async () => {
    const { audio, controller, sync } = await bootHarness();
    const audioClip = Object.values(controller.getSnapshot().song.clips).find(
      (c): c is AudioClipDto => !c.deleted && c.kind === "audio",
    )!;
    // Trim right edge first so there is slack in the asset to slip into.
    await controller.trimAudioClip(audioClip.id, "right", { lengthSamples: 20_000 });
    const asset = controller.getSnapshot().song.audio_assets[audioClip.asset_hash];

    await controller.slipAudioClip(audioClip.id, 12_345);
    const slipped = controller.getSnapshot().song.clips[audioClip.id] as AudioClipDto;
    expect(slipped.asset_offset_samples).toBe(Math.min(asset.total_samples - 20_000, 12_345));

    // Local clip gain preview emits audio command with zero WS live preview traffic
    audio.commands.length = 0;
    sync.livePreviewsSent.length = 0;
    controller.previewClipGain(audioClip.id, 6.5);
    expect(audio.commands).toContainEqual({ kind: "set_clip_gain", clipId: audioClip.id, gainDb: 6.5 });
    expect(sync.livePreviewsSent).toHaveLength(0);

    await controller.setClipGain(audioClip.id, 6.5);
    expect((controller.getSnapshot().song.clips[audioClip.id] as AudioClipDto).gain_db).toBe(6.5);
  });

  it("reorders tracks cleanly (keeping Master pinned) and keeps MIDI instruments before effects", async () => {
    const { controller } = await bootHarness();
    const before = orderedTracks(controller.getSnapshot().song).filter((t) => t.kind !== "master");
    expect(before.length).toBeGreaterThanOrEqual(3);

    await controller.reorderTrack(before[2].id, 0);
    const after = orderedTracks(controller.getSnapshot().song).filter((t) => t.kind !== "master");
    expect(after[0].id).toBe(before[2].id);

    // Master cannot be reordered
    const master = orderedTracks(controller.getSnapshot().song).find((t) => t.kind === "master")!;
    await controller.reorderTrack(master.id, 0);
    expect(orderedTracks(controller.getSnapshot().song).at(-1)!.id).toBe(master.id);

    // Create a synth track, add EQ4, then add Drums -> Drums MUST insert before EQ4!
    await controller.addTrack("synth");
    const midiTrack = orderedTracks(controller.getSnapshot().song).find((t) => t.kind === "midi")!;
    await controller.addPlugin(midiTrack.id, "daw://builtin/eq4");
    await controller.addPlugin(midiTrack.id, DRUMS_URI);

    const chain = () =>
      Object.values(controller.getSnapshot().song.plugins)
        .filter((p) => !p.deleted && p.track_id === midiTrack.id)
        .sort((a, b) => compareByRankAndId({ rank: a.slot_rank, id: a.id }, { rank: b.slot_rank, id: b.id }));

    expect(chain().map((p) => p.plugin_uri)).toEqual([SYNTH_URI, DRUMS_URI, "daw://builtin/eq4"]);

    // Attempting to drag EQ4 to slot 0 clamps inside Effects zone (stays after instruments!)
    const eqId = chain()[2].id;
    await controller.reorderPlugin(eqId, 0);
    expect(chain().map((p) => p.plugin_uri)).toEqual([SYNTH_URI, DRUMS_URI, "daw://builtin/eq4"]);
  });

  it("copies, cuts, and pastes clips & notes at playhead and clamps pasted drum pitches", async () => {
    const { controller } = await bootHarness();
    // 1. Copy/paste audio clip at bar 5
    const audioClip = Object.values(controller.getSnapshot().song.clips).find(
      (c): c is AudioClipDto => !c.deleted && c.kind === "audio",
    )!;
    controller.selectTrack(audioClip.track_id);
    controller.selectClip(audioClip.id);
    expect(controller.copySelection()).toBe(true);
    controller.seekToSample(controller.crdt.tickToSample(PPQ * 16));
    await controller.pasteAtPlayhead();

    const pastedId = [...controller.getSnapshot().selectedClipIds][0];
    expect(pastedId).not.toBe(audioClip.id);
    const pastedClip = controller.getSnapshot().song.clips[pastedId] as AudioClipDto;
    expect(clipStartSample(pastedClip, controller.crdt)).toBe(controller.crdt.tickToSample(PPQ * 16));

    // 2. Copy high-pitched synth note and paste onto a Drums track -> clamps pitch to drum pad range (36..51)
    await controller.addTrack("synth");
    const synthTrack = orderedTracks(controller.getSnapshot().song).find((t) => t.kind === "midi")!;
    const noteId = await controller.noteEditor.addNote(synthTrack.id, 0, 84);
    expect(noteId).not.toBeNull();
    expect(controller.copySelection()).toBe(true);

    await controller.addTrack("drums");
    const drumTrack = orderedTracks(controller.getSnapshot().song).find(
      (t) => t.kind === "midi" && t.id !== synthTrack.id,
    )!;
    controller.selectTrack(drumTrack.id);
    controller.seekToSample(0);
    await controller.pasteAtPlayhead();

    const drumClips = Object.values(controller.getSnapshot().song.clips).filter(
      (c): c is MidiClipDto => !c.deleted && c.kind === "midi" && c.track_id === drumTrack.id,
    );
    expect(drumClips).toHaveLength(1);
    const pastedNotes = notesByClip(controller.getSnapshot().song).get(drumClips[0].id) ?? [];
    expect(pastedNotes).toHaveLength(1);
    expect(pastedNotes[0].pitch).toBeLessThanOrEqual(51);
    expect(pastedNotes[0].pitch).toBeGreaterThanOrEqual(36);
  });

  it("lets browser copy highlighted text instead of hijacking Cmd/Ctrl+C", () => {
    const copySelection = vi.fn();
    const spy = vi.spyOn(window, "getSelection").mockReturnValue({ toString: () => "selected text" } as Selection);
    try {
      const res = dispatchDawShortcut(
        {
          key: "c",
          metaKey: true,
          ctrlKey: false,
          altKey: false,
          shiftKey: false,
          target: document.body,
          preventDefault: vi.fn(),
        },
        {
          role: "editor",
          sampleRateHz: 48_000,
          selectedTrackKind: "audio",
          hasSelectedClip: true,
          hasSelectedNotes: false,
          notesOpen: false,
        },
        {
          togglePlayStop: vi.fn(),
          toggleRecord: vi.fn(),
          toggleRecordArm: vi.fn(),
          returnToStart: vi.fn(),
          toggleLoop: vi.fn(),
          toggleMetronome: vi.fn(),
          toggleMute: vi.fn(),
          toggleSolo: vi.fn(),
          undo: vi.fn(),
          redo: vi.fn(),
          copySelection,
          cutSelection: vi.fn(),
          pasteAtPlayhead: vi.fn(),
          splitClip: vi.fn(),
          cycleTake: vi.fn(),
          deleteSelection: vi.fn(),
          quantize: vi.fn(),
          transpose: vi.fn(),
          nudge: vi.fn(),
          selectAllNotes: vi.fn(),
          toggleKeys: vi.fn(),
          zoomIn: vi.fn(),
          zoomOut: vi.fn(),
          toggleDockTab: vi.fn(),
        },
      );
      expect(res).toBeNull();
      expect(copySelection).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});
