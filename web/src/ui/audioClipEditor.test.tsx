import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { canvasCalls } from "../../vitest.setup";
import { CANONICAL_SAMPLE_RATE_HZ, ClipField, PPQ, TableId, type AudioClipDto, type CellValueDto } from "../contracts";
import type { AudioQuantizePreview } from "../state/audioQuantize";
import { TEST_SESSION, bootHarness, createHarness, type HarnessOptions } from "../state/testHarness";
import { DawApp } from "./DawApp";
import { drawAudioClipEditor, drawClipQuantizeOverlay, gainDbToLinear } from "./audioClipEditorRenderer";
import {
  CLIP_EDITOR_FADE_HANDLE_PX,
  CLIP_EDITOR_RULER_H_PX,
  EMPTY_CLIP_EDITOR_DRAFT,
  activeClipGeometry,
  clipSampleToX,
  createClipEditorView,
  fitClipsToViewport,
  hitTestClipEditor,
} from "./audioClipEditorView";
import { chooseOption } from "./controls/testing";
import { EMPTY_DRAFT, createView, layoutClips } from "./timelineView";

afterEach(cleanup);

const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
const SAMPLES_PER_MS = CANONICAL_SAMPLE_RATE_HZ / 1000;

async function mount(opts?: HarnessOptions) {
  const h = createHarness(opts);
  render(<DawApp controller={h.controller} session={TEST_SESSION} />);
  await waitFor(() => expect(h.controller.getSnapshot().booted).toBe(true));
  await settle();
  const clipByName = (name: string): AudioClipDto =>
    Object.values(h.crdt.getSongState().clips).find(
      (c): c is AudioClipDto => !c.deleted && c.kind === "audio" && c.name === name,
    )!;
  const clipById = (id: string): AudioClipDto => h.crdt.getSongState().clips[id] as AudioClipDto;
  return { ...h, clipByName, clipById };
}

describe("Audio Clip Editor (BEN-92)", () => {
  it("switches the 3rd dock tab between Clip (audio) and Notes (instrument), handles empty state, 3 shortcut, and double-click", async () => {
    const h = await mount();
    const dock = screen.getByTestId("bottom-dock");
    // Demo song starts on Drums (audio track) with no clip selected -> 3rd tab is "Clip".
    expect(within(dock).getByRole("button", { name: "Clip" })).toBeInTheDocument();
    expect(within(dock).queryByRole("button", { name: "Notes" })).toBeNull();

    // Pressing `3` opens the Clip tab and shows the clean empty state when no audio clip is selected.
    fireEvent.keyDown(window, { key: "3" });
    expect(h.controller.getSnapshot()).toMatchObject({ dockOpen: true, dockTab: "notes" });
    expect(screen.getByTestId("audio-clip-editor-empty")).toHaveTextContent("Select an audio clip");

    // Switching to an instrument track changes the 3rd tab title to "Notes" and shows the Piano Roll.
    await act(() => h.controller.addTrack("synth"));
    expect(within(screen.getByTestId("bottom-dock")).getByRole("button", { name: "Notes" })).toBeInTheDocument();
    expect(screen.getByTestId("piano-roll")).toBeInTheDocument();

    // Closing the dock and double-clicking an audio clip body on the timeline opens the Clip tab.
    act(() => h.controller.toggleDockTab("notes"));
    expect(screen.queryByTestId("bottom-dock")).toBeNull();

    const snap = h.controller.getSnapshot();
    const view = createView({ widthPx: 800, heightPx: 400 }, { x: 0, y: 0 }, snap, h.crdt);
    const clip = h.clipByName("Kit Loop A");
    const box = layoutClips(view, snap.song, EMPTY_DRAFT).find((b) => b.clip.id === clip.id)!;
    const timeline = screen.getByTestId("timeline-canvas");
    // Click well inside the clip body below the header and gain line.
    fireEvent.doubleClick(timeline, { clientX: box.x + 24, clientY: box.bodyY + box.bodyH - 6 });

    expect(h.controller.getSnapshot()).toMatchObject({ dockOpen: true, dockTab: "notes" });
    expect(h.controller.getSnapshot().selectedClipIds.has(clip.id)).toBe(true);
    expect(screen.getByTestId("audio-clip-editor")).toBeInTheDocument();
    expect(within(screen.getByTestId("bottom-dock")).getByRole("button", { name: "Clip" })).toBeInTheDocument();
  });

  it("previews clip gain live during drag, commits once on release, supports click-to-type readout, and undoes in 1 step", async () => {
    const h = await mount();
    const clip = h.clipByName("Kit Loop A");
    act(() => {
      h.controller.selectClip(clip.id);
      h.controller.showDockTab("notes");
    });

    const slider = screen.getByTestId("clip-gain-slider");
    const batchesBefore = h.sync.appliedBatches.length;
    h.audio.commands.length = 0;

    fireEvent.pointerDown(slider, { pointerId: 1, button: 0, clientX: 50, clientY: 10 });
    fireEvent.pointerMove(slider, { pointerId: 1, clientX: 65, clientY: 10 });
    // Live worklet preview emitted mid-drag with zero CRDT commits.
    expect(h.audio.commands.some((c) => c.kind === "set_clip_gain" && c.clipId === clip.id)).toBe(true);
    expect(h.sync.appliedBatches).toHaveLength(batchesBefore);

    fireEvent.pointerUp(slider, { pointerId: 1, clientX: 65, clientY: 10 });
    await settle();
    expect(h.sync.appliedBatches).toHaveLength(batchesBefore + 1);
    expect(h.clipById(clip.id).gain_db).not.toBe(0);

    // Undo restores original gain in 1 step.
    await act(() => h.controller.undo());
    expect(h.clipById(clip.id).gain_db).toBe(0);

    // Click-to-type numeric readout commits exact dB value in 1 batch and undoes in 1 step.
    const batchesBeforeType = h.sync.appliedBatches.length;
    fireEvent.click(screen.getByTestId("clip-gain-readout"));
    const input = screen.getByTestId("clip-gain-readout-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "-6 dB" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await settle();
    expect(h.sync.appliedBatches).toHaveLength(batchesBeforeType + 1);
    expect(h.clipById(clip.id).gain_db).toBeCloseTo(-6, 3);

    await act(() => h.controller.undo());
    expect(h.clipById(clip.id).gain_db).toBe(0);
  });

  it("edits fade-in and fade-out via numeric readouts and canvas handles in 1 undo step each", async () => {
    const h = await mount();
    const clip = h.clipByName("Kit Loop A");
    const origIn = clip.fade_in_samples;
    const origOut = clip.fade_out_samples;
    act(() => {
      h.controller.selectClip(clip.id);
      h.controller.showDockTab("notes");
    });

    // Click-to-type Fade In = 250 ms (12,000 samples)
    const batches0 = h.sync.appliedBatches.length;
    fireEvent.click(screen.getByTestId("clip-fade-in-readout"));
    const inInput = screen.getByTestId("clip-fade-in-readout-input") as HTMLInputElement;
    fireEvent.change(inInput, { target: { value: "250 ms" } });
    fireEvent.keyDown(inInput, { key: "Enter" });
    await settle();
    expect(h.sync.appliedBatches).toHaveLength(batches0 + 1);
    expect(h.clipById(clip.id).fade_in_samples).toBe(250 * SAMPLES_PER_MS);
    await act(() => h.controller.undo());
    expect(h.clipById(clip.id).fade_in_samples).toBe(origIn);

    // Click-to-type Fade Out = 500 ms (24,000 samples)
    const batches1 = h.sync.appliedBatches.length;
    fireEvent.click(screen.getByTestId("clip-fade-out-readout"));
    const outInput = screen.getByTestId("clip-fade-out-readout-input") as HTMLInputElement;
    fireEvent.change(outInput, { target: { value: "500" } });
    fireEvent.keyDown(outInput, { key: "Enter" });
    await settle();
    expect(h.sync.appliedBatches).toHaveLength(batches1 + 1);
    expect(h.clipById(clip.id).fade_out_samples).toBe(500 * SAMPLES_PER_MS);
    await act(() => h.controller.undo());
    expect(h.clipById(clip.id).fade_out_samples).toBe(origOut);

    // Canvas fade-in handle drag
    const canvas = screen.getByTestId("audio-clip-waveform") as HTMLCanvasElement;
    const viewport = fitClipsToViewport([h.clipById(clip.id)], h.crdt, 800);
    const view = createClipEditorView({ widthPx: 800, heightPx: 240 }, viewport, h.crdt);
    const asset = h.crdt.getSongState().audio_assets[clip.asset_hash];
    const geom = activeClipGeometry(view, h.clipById(clip.id), asset, EMPTY_CLIP_EDITOR_DRAFT);
    const handleX = geom.fadeInHandleX + CLIP_EDITOR_FADE_HANDLE_PX / 2;
    const handleY = CLIP_EDITOR_RULER_H_PX + 4;
    const batches2 = h.sync.appliedBatches.length;

    fireEvent.pointerDown(canvas, { pointerId: 1, button: 0, clientX: handleX, clientY: handleY });
    fireEvent.pointerMove(canvas, { pointerId: 1, clientX: handleX + 40, clientY: handleY });
    fireEvent.pointerUp(canvas, { pointerId: 1, clientX: handleX + 40, clientY: handleY });
    await settle();
    expect(h.sync.appliedBatches).toHaveLength(batches2 + 1);
    expect(h.clipById(clip.id).fade_in_samples).toBeGreaterThan(origIn);
    await act(() => h.controller.undo());
    expect(h.clipById(clip.id).fade_in_samples).toBe(origIn);
  });

  it("renames and mutes the clip inline in 1 undo step each", async () => {
    const h = await mount();
    const clip = h.clipByName("Kit Loop A");
    act(() => {
      h.controller.selectClip(clip.id);
      h.controller.showDockTab("notes");
    });

    const editor = screen.getByTestId("audio-clip-editor");
    // Inline rename
    const batches0 = h.sync.appliedBatches.length;
    fireEvent.click(within(editor).getByText("Kit Loop A"));
    const nameInput = within(editor).getByLabelText("Clip name") as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: "Tight Kit" } });
    fireEvent.keyDown(nameInput, { key: "Enter" });
    await settle();
    expect(h.sync.appliedBatches).toHaveLength(batches0 + 1);
    expect(h.clipById(clip.id).name).toBe("Tight Kit");
    await act(() => h.controller.undo());
    expect(h.clipById(clip.id).name).toBe("Kit Loop A");

    // Mute toggle
    const muteBtn = screen.getByTestId("clip-mute-btn");
    expect(muteBtn).toHaveAttribute("aria-pressed", "false");
    const batches1 = h.sync.appliedBatches.length;
    fireEvent.click(muteBtn);
    await settle();
    expect(h.sync.appliedBatches).toHaveLength(batches1 + 1);
    expect(h.clipById(clip.id).mute).toBe(true);
    expect(muteBtn).toHaveAttribute("aria-pressed", "true");
    await act(() => h.controller.undo());
    expect(h.clipById(clip.id).mute).toBe(false);
  });

  it("trims left/right edges (with snap grid & Cmd snap bypass) and slips inside body in 1 undo step each", async () => {
    const h = await mount();
    const clip = h.clipByName("Kit Loop A");
    act(() => {
      h.controller.setSnapGrid("1/4");
      h.controller.selectClip(clip.id);
      h.controller.showDockTab("notes");
    });

    const canvas = screen.getByTestId("audio-clip-waveform") as HTMLCanvasElement;
    const getView = () => {
      const vp = fitClipsToViewport([clip], h.crdt, 800);
      return createClipEditorView({ widthPx: 800, heightPx: 240 }, vp, h.crdt);
    };
    const asset = h.crdt.getSongState().audio_assets[clip.asset_hash];
    const view = getView();
    const geom = activeClipGeometry(view, clip, asset, EMPTY_CLIP_EDITOR_DRAFT);
    const midY = view.bodyTopPx + view.bodyHeightPx / 2;

    // 1. Snapped right trim: drag right handle left to ~bar 3 (8 beats = 192,000 samples)
    const targetRightX = clipSampleToX(view, 192_000);
    const batchesRight = h.sync.appliedBatches.length;
    fireEvent.pointerDown(canvas, { pointerId: 1, button: 0, clientX: geom.rightX, clientY: midY });
    fireEvent.pointerMove(canvas, { pointerId: 1, clientX: targetRightX, clientY: midY });
    fireEvent.pointerUp(canvas, { pointerId: 1, clientX: targetRightX, clientY: midY });
    await settle();
    expect(h.sync.appliedBatches).toHaveLength(batchesRight + 1);
    const afterRight = h.clipById(clip.id);
    expect(afterRight.length_samples).toBe(192_000);

    // 2. Cmd+Drag left trim bypasses the 1/4 grid (lands off-grid, not a multiple of 24,000 samples).
    const offGridX = geom.leftX + 19;
    const batchesLeft = h.sync.appliedBatches.length;
    fireEvent.pointerDown(canvas, { pointerId: 2, button: 0, clientX: geom.leftX, clientY: midY, metaKey: true });
    fireEvent.pointerMove(canvas, { pointerId: 2, clientX: offGridX, clientY: midY, metaKey: true });
    fireEvent.pointerUp(canvas, { pointerId: 2, clientX: offGridX, clientY: midY, metaKey: true });
    await settle();
    expect(h.sync.appliedBatches).toHaveLength(batchesLeft + 1);
    const afterLeft = h.clipById(clip.id);
    expect(afterLeft.asset_offset_samples).toBeGreaterThan(0);
    expect(afterLeft.asset_offset_samples % 24_000).not.toBe(0);
    expect(afterLeft.length_samples).toBe(192_000 - afterLeft.asset_offset_samples);

    // Undo left trim restores start & length in 1 step.
    await act(() => h.controller.undo());
    expect(h.clipById(clip.id).asset_offset_samples).toBe(0);
    expect(h.clipById(clip.id).length_samples).toBe(192_000);

    // 3. Dragging inside waveform body slips `asset_offset_samples` in 1 undo step.
    const bodyX = (geom.leftX + targetRightX) / 2;
    const batchesSlip = h.sync.appliedBatches.length;
    fireEvent.pointerDown(canvas, { pointerId: 3, button: 0, clientX: bodyX, clientY: midY });
    fireEvent.pointerMove(canvas, { pointerId: 3, clientX: bodyX - 40, clientY: midY });
    fireEvent.pointerUp(canvas, { pointerId: 3, clientX: bodyX - 40, clientY: midY });
    await settle();
    expect(h.sync.appliedBatches).toHaveLength(batchesSlip + 1);
    expect(h.clipById(clip.id).asset_offset_samples).toBeGreaterThan(0);
    expect(h.clipById(clip.id).length_samples).toBe(192_000);

    await act(() => h.controller.undo());
    expect(h.clipById(clip.id).asset_offset_samples).toBe(0);
  });

  it("embeds Quantize controls (Grid, Threshold, Strength, Swing, Crossfade), draws transient & target overlay, keeps slices selected, and undoes", async () => {
    const h = await mount();
    const clip = h.clipByName("Kit Loop A");
    act(() => {
      h.controller.selectClip(clip.id);
      h.controller.showDockTab("notes");
    });

    // Open Quantize section via the Clip Editor toolbar toggle
    fireEvent.click(screen.getByTestId("clip-quantize-toggle"));
    await settle();
    const qPanel = screen.getByTestId("audio-quantize");
    expect(within(qPanel).getByTestId("audio-quantize-status")).toHaveTextContent("16 slices");

    // Change Quantize Grid to 1 bar -> fewer slices; then back to 1/16 -> 16 slices.
    chooseOption(within(qPanel).getByRole("combobox", { name: "Quantize grid" }), "1 bar");
    await settle();
    expect(h.controller.getSnapshot().snapGrid).toBe("1bar");
    expect(Number(within(qPanel).getByTestId("audio-quantize-status").textContent?.split(" ")[0])).toBeLessThan(16);

    chooseOption(within(qPanel).getByRole("combobox", { name: "Quantize grid" }), "1/16");
    await settle();
    expect(within(qPanel).getByTestId("audio-quantize-status")).toHaveTextContent("16 slices");

    // Verify drawClipQuantizeOverlay renders both transients and projected quantized targets + connectors.
    const canvas = document.createElement("canvas");
    const vp = fitClipsToViewport([clip], h.crdt, 800);
    const view = createClipEditorView({ widthPx: 800, heightPx: 240 }, vp, h.crdt);
    const preview: AudioQuantizePreview = {
      clipId: clip.id,
      thresholdPct: 15,
      strengthPct: 100,
      swingPct: 50,
      crossfadeMs: 10,
      percent: 100,
      onsets: [22_500, 48_000],
      cuts: new Set([22_500, 48_000]),
      slices: [
        {
          name: "Kit Loop A #1",
          source_offset_samples: 22_500,
          start_tick: PPQ, // shifted from 22,500 -> 24,000 samples so connector draws
          asset_offset_samples: 22_500,
          length_samples: 25_500,
          fade_in_samples: 0,
          fade_out_samples: 480,
        },
      ],
      problem: null,
      failed: false,
    };
    drawClipQuantizeOverlay(canvas.getContext("2d")!, view, 0, preview);
    const calls = canvasCalls(canvas);
    expect(calls.some((c) => c.op === "setLineDash")).toBe(true);
    expect(calls.filter((c) => c.op === "fill").length).toBeGreaterThanOrEqual(3); // 2 cut heads + 1 target marker

    // Apply quantize -> keeps all 16 slices selected and displays the multi-clip range cleanly.
    const batchesBefore = h.sync.appliedBatches.length;
    fireEvent.click(within(qPanel).getByRole("button", { name: "Apply" }));
    await settle();
    expect(screen.queryByTestId("audio-quantize")).toBeNull();
    expect(h.sync.appliedBatches).toHaveLength(batchesBefore + 1);
    expect(h.controller.getSnapshot().selectedClipIds.size).toBe(16);
    expect(screen.getByTestId("clip-editor-selection-count")).toHaveTextContent("16 clips");

    // Undo restores the original clip in 1 step.
    await act(() => h.controller.undo());
    expect(h.crdt.getSongState().clips[clip.id].deleted).toBe(false);
  });

  it("shows the last selected audio clip on multi-selection and applies Gain and Mute to all selected clips in 1 atomic batch", async () => {
    const h = await mount();
    const drums = h.clipByName("Kit Loop A");
    const bass = h.clipByName("P-Bass Take 1");
    act(() => {
      h.controller.selectClip(drums.id);
      h.controller.selectClip(bass.id, true);
      h.controller.showDockTab("notes");
    });

    const editor = screen.getByTestId("audio-clip-editor");
    // Last selected clip ("P-Bass Take 1", -1.5 dB) is shown as active clip.
    expect(within(editor).getByText("P-Bass Take 1")).toBeInTheDocument();
    expect(screen.getByTestId("clip-editor-selection-count")).toHaveTextContent("2 clips");
    expect(screen.getByTestId("clip-gain-readout")).toHaveTextContent("-1.5 dB");

    // Applying Gain sets both clips in 1 atomic batch and undoes both in 1 step.
    const batches0 = h.sync.appliedBatches.length;
    fireEvent.click(screen.getByTestId("clip-gain-readout"));
    const input = screen.getByTestId("clip-gain-readout-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "-4.5" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await settle();
    expect(h.sync.appliedBatches).toHaveLength(batches0 + 1);
    expect(h.clipById(drums.id).gain_db).toBeCloseTo(-4.5, 3);
    expect(h.clipById(bass.id).gain_db).toBeCloseTo(-4.5, 3);

    await act(() => h.controller.undo());
    expect(h.clipById(drums.id).gain_db).toBeCloseTo(0, 3);
    expect(h.clipById(bass.id).gain_db).toBeCloseTo(-1.5, 3);

    // Applying Mute mutes both clips in 1 atomic batch and undoes both in 1 step.
    const batches1 = h.sync.appliedBatches.length;
    fireEvent.click(screen.getByTestId("clip-mute-btn"));
    await settle();
    expect(h.sync.appliedBatches).toHaveLength(batches1 + 1);
    expect(h.clipById(drums.id).mute).toBe(true);
    expect(h.clipById(bass.id).mute).toBe(true);

    await act(() => h.controller.undo());
    expect(h.clipById(drums.id).mute).toBe(false);
    expect(h.clipById(bass.id).mute).toBe(false);
  });

  it("allows viewer role to inspect, zoom, and scroll while keeping all mutating controls and handles read-only", async () => {
    const h = await mount({ sync: { role: "viewer" } });
    const clip = h.clipByName("Kit Loop A");
    act(() => {
      h.controller.selectClip(clip.id);
      h.controller.showDockTab("notes");
    });

    expect(screen.getByTestId("audio-clip-editor")).toBeInTheDocument();
    expect(screen.getByTestId("clip-mute-btn")).toBeDisabled();
    expect(screen.getByTestId("clip-quantize-toggle")).toBeDisabled();
    expect(screen.getByTestId("clip-gain-slider")).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByTestId("clip-fade-in-slider")).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByTestId("clip-fade-out-slider")).toHaveAttribute("aria-disabled", "true");

    // Viewer can zoom & scroll the waveform without errors.
    const zoomInBtn = screen.getByRole("button", { name: "Zoom in waveform" });
    expect(zoomInBtn).not.toBeDisabled();
    fireEvent.click(zoomInBtn);
    const canvas = screen.getByTestId("audio-clip-waveform");
    fireEvent.wheel(canvas, { deltaY: 40 });
    fireEvent.wheel(canvas, { deltaY: -40, metaKey: true });

    // Attempting to drag trim, fade, or slip handles commits zero batches.
    const batches = h.sync.appliedBatches.length;
    fireEvent.pointerDown(canvas, { pointerId: 1, button: 0, clientX: 64, clientY: 120 });
    fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 160, clientY: 120 });
    fireEvent.pointerUp(canvas, { pointerId: 1, clientX: 160, clientY: 120 });
    await settle();
    expect(h.sync.appliedBatches).toHaveLength(batches);

    // Clicking name does not open rename input for viewer.
    fireEvent.click(within(screen.getByTestId("audio-clip-editor")).getByText("Kit Loop A"));
    expect(screen.queryByLabelText("Clip name")).toBeNull();
  });

  it("scales rendered waveform amplitude by effective gain_db and draws dimmed recording outside trimmed clip bounds", async () => {
    const h = await bootHarness();
    const clip = Object.values(h.crdt.getSongState().clips).find(
      (c): c is AudioClipDto => !c.deleted && c.kind === "audio" && c.name === "Kit Loop A",
    )!;
    // Trim both sides so dimmed recording exists before & after clip bounds.
    await h.controller.trimAudioClip(clip.id, "left", { start: { type: "samples", value: 48_000 } });
    await h.controller.trimAudioClip(clip.id, "right", { lengthSamples: 192_000 });

    const snap = h.controller.getSnapshot();
    const trimmed = snap.song.clips[clip.id] as AudioClipDto;
    const track = snap.song.tracks[trimmed.track_id];
    const asset = snap.song.audio_assets[trimmed.asset_hash];
    const peaks = new Int16Array(Math.ceil(asset.total_samples / 256) * asset.channels * 2);
    for (let i = 0; i < peaks.length; i += 2) {
      peaks[i] = -16_000;
      peaks[i + 1] = 16_000;
    }
    const peaksByHash = new Map([[asset.peaks_hash, peaks]]);
    const vp = fitClipsToViewport([trimmed], h.crdt, 800);
    const view = createClipEditorView({ widthPx: 800, heightPx: 240 }, vp, h.crdt);

    const drawHeightAt = (gainDb: number) => {
      const canvas = document.createElement("canvas");
      drawAudioClipEditor(canvas.getContext("2d")!, {
        view,
        song: snap.song,
        clips: [trimmed],
        activeClip: { ...trimmed, gain_db: gainDb },
        track,
        peaksByHash,
        unhydratedAssets: new Set(),
        draft: EMPTY_CLIP_EDITOR_DRAFT,
        quantizePreview: null,
        transportSample: 96_000,
        isEditor: true,
        hoveredHit: null,
      });
      // Peak bars are 1px-wide fillRects inside the waveform body.
      const bars = canvasCalls(canvas)
        .filter((c) => c.op === "fillRect" && c.args[2] === 1 && Number(c.args[3]) > 1)
        .map((c) => Number(c.args[3]));
      return Math.max(...bars);
    };

    expect(gainDbToLinear(0)).toBe(1);
    expect(gainDbToLinear(-96)).toBe(0);
    expect(drawHeightAt(0)).toBeGreaterThan(drawHeightAt(-12));

    // Verify hitTestClipEditor recognizes ruler, fade handles, trim edges, and slip body.
    const geom = activeClipGeometry(view, trimmed, asset, EMPTY_CLIP_EDITOR_DRAFT);
    expect(hitTestClipEditor(view, trimmed, asset, EMPTY_CLIP_EDITOR_DRAFT, 100, 10)).toEqual({ kind: "ruler" });
    expect(
      hitTestClipEditor(view, trimmed, asset, EMPTY_CLIP_EDITOR_DRAFT, geom.fadeInHandleX + 2, view.bodyTopPx + 3),
    ).toEqual({ kind: "fade", edge: "in" });
    expect(
      hitTestClipEditor(view, trimmed, asset, EMPTY_CLIP_EDITOR_DRAFT, geom.leftX, view.bodyTopPx + 100),
    ).toEqual({ kind: "trim", edge: "left" });
    expect(
      hitTestClipEditor(view, trimmed, asset, EMPTY_CLIP_EDITOR_DRAFT, geom.rightX, view.bodyTopPx + 100),
    ).toEqual({ kind: "trim", edge: "right" });
    expect(
      hitTestClipEditor(view, trimmed, asset, EMPTY_CLIP_EDITOR_DRAFT, (geom.leftX + geom.rightX) / 2, view.bodyTopPx + 100),
    ).toEqual({ kind: "body" });
  });

  /** The editor canvas as it is framed for `clip`, 800 px wide as in jsdom. */
  function framed(h: Awaited<ReturnType<typeof mount>>, clip: AudioClipDto) {
    const canvas = screen.getByTestId("audio-clip-waveform") as HTMLCanvasElement;
    const view = createClipEditorView({ widthPx: 800, heightPx: 240 }, fitClipsToViewport([clip], h.crdt, 800), h.crdt);
    const geom = activeClipGeometry(view, clip, h.crdt.getSongState().audio_assets[clip.asset_hash], EMPTY_CLIP_EDITOR_DRAFT);
    const drag = async (from: [number, number], to: [number, number], mods = {}) => {
      fireEvent.pointerDown(canvas, { pointerId: 1, button: 0, clientX: from[0], clientY: from[1], ...mods });
      fireEvent.pointerMove(canvas, { pointerId: 1, clientX: to[0], clientY: to[1], ...mods });
      fireEvent.pointerUp(canvas, { pointerId: 1, clientX: to[0], clientY: to[1], ...mods });
      await settle();
    };
    return { canvas, view, geom, drag, midY: view.bodyTopPx + view.bodyHeightPx / 2 };
  }

  it("snaps fade handles to the grid, and not while Cmd is held", async () => {
    const h = await mount();
    const clip = h.clipByName("Kit Loop A");
    act(() => {
      h.controller.setSnapGrid("1/4");
      h.controller.selectClip(clip.id);
      h.controller.showDockTab("notes");
    });
    const { view, geom, drag } = framed(h, clip);
    const y = view.bodyTopPx + 4;
    // Near beat 2, which is 24,000 samples in.
    const from: [number, number] = [geom.fadeInHandleX + 4, y];
    const to: [number, number] = [clipSampleToX(view, 27_000), y];
    await drag(from, to);
    expect(h.clipById(clip.id).fade_in_samples).toBe(24_000);
    await act(() => h.controller.undo());
    await drag(from, to, { metaKey: true });
    const free = h.clipById(clip.id).fade_in_samples;
    expect(Math.abs(free - 27_000)).toBeLessThan(1_000);
    expect(free).not.toBe(24_000);
  });

  it("trims to the same data as the same drag on the timeline", async () => {
    const h = await mount();
    const clip = h.clipByName("Kit Loop A");
    act(() => {
      h.controller.setSnapGrid("1/4");
      h.controller.selectClip(clip.id);
      h.controller.showDockTab("notes");
    });
    const { view, geom, drag, midY } = framed(h, clip);
    const timeline = screen.getByTestId("timeline-canvas");
    const tlView = createView({ widthPx: 800, heightPx: 400 }, { x: 0, y: 0 }, h.controller.getSnapshot(), h.crdt);
    const box = layoutClips(tlView, h.controller.getSnapshot().song, EMPTY_DRAFT).find((b) => b.clip.id === clip.id)!;
    const target = 72_000;
    await drag([geom.leftX, midY], [clipSampleToX(view, target), midY]);
    const fromEditor = h.clipById(clip.id);
    expect(fromEditor.asset_offset_samples).toBe(target);
    await act(() => h.controller.undo());

    const y = box.y + 8;
    const x = box.x + (target / clip.length_samples) * box.w;
    fireEvent.pointerDown(timeline, { pointerId: 1, button: 0, clientX: box.x + 2, clientY: y });
    fireEvent.pointerMove(timeline, { pointerId: 1, clientX: x, clientY: y });
    fireEvent.pointerUp(timeline, { pointerId: 1, clientX: x, clientY: y });
    await settle();
    expect(h.clipById(clip.id)).toEqual(fromEditor);
  });

  it("shows changes made elsewhere, and follows a clip that is moved out of sight", async () => {
    const h = await mount();
    const clip = h.clipByName("Kit Loop A");
    act(() => {
      h.controller.selectClip(clip.id);
      h.controller.showDockTab("notes");
    });
    const change = async (field: number, value: CellValueDto) => {
      act(() => {
        h.crdt.mergeDelta({
          from_seq: 0,
          to_seq: 1,
          has_more: false,
          assets: [],
          cells: [
            {
              key: { table: TableId.Clip, entity_id: clip.id, field_id: field },
              value,
              hlc: { wall_ms: Date.now() + 60_000, counter: 0, actor_id: "01940000-0000-4000-8000-0000000000bb" },
            },
          ],
        });
        h.sync.emitIncomingDeltaSeq(100 + field);
      });
      await settle();
    };
    await change(ClipField.GainDb, { type: "finite_f32", value: -9 });
    expect(screen.getByTestId("clip-gain-readout")).toHaveTextContent("-9.0 dB");
    await change(ClipField.FadeInSamples, { type: "u32", value: 200 * SAMPLES_PER_MS });
    expect(screen.getByTestId("clip-fade-in-readout")).toHaveTextContent("200 ms");

    const canvas = screen.getByTestId("audio-clip-waveform") as HTMLCanvasElement;
    canvasCalls(canvas).length = 0;
    await change(ClipField.Start, { type: "timeline_pos", value: { type: "ticks", value: 200 * 4 * PPQ } });
    const labels = canvasCalls(canvas).filter((c) => c.op === "fillText").map((c) => c.args[0]);
    expect(labels).toContain("201");
  });

  it("shows the clip when Q is pressed on an instrument track, and ends the preview when the tab is left", async () => {
    const h = await mount();
    const clip = h.clipByName("Kit Loop A");
    act(() => h.controller.selectClip(clip.id));
    await act(() => h.controller.addTrack("synth"));
    act(() => h.controller.selectClips([clip.id]));
    expect(h.controller.getSnapshot().selectedTrackId).not.toBe(clip.track_id);
    fireEvent.keyDown(document.body, { key: "q" });
    await settle();
    expect(h.controller.getSnapshot().selectedTrackId).toBe(clip.track_id);
    expect(screen.getByTestId("audio-quantize")).toBeInTheDocument();
    expect(h.audio.openAnalyses).toBe(1);

    fireEvent.keyDown(document.body, { key: "1" });
    expect(h.controller.getSnapshot().audioQuantize).toBeNull();
    expect(h.audio.openAnalyses).toBe(0);
  });

  it("fits an hour of audio, draws one column per pixel, and leaves idle frames alone", async () => {
    const h = await mount();
    const clip = h.clipByName("Kit Loop A");
    const song = h.controller.getSnapshot().song;
    const hour = 3_600 * CANONICAL_SAMPLE_RATE_HZ;
    const long: AudioClipDto = { ...clip, length_samples: hour };
    const asset = { ...song.audio_assets[clip.asset_hash], total_samples: hour };
    const longSong = { ...song, audio_assets: { ...song.audio_assets, [clip.asset_hash]: asset } };
    const peaks = new Int16Array((hour / 256) * asset.channels * 2);
    // One loud bin half way must not get lost far out.
    const loud = Math.floor(hour / 512) * asset.channels * 2;
    peaks[loud] = -30_000;
    peaks[loud + 1] = 30_000;
    const vp = fitClipsToViewport([long], h.crdt, 800);
    const view = createClipEditorView({ widthPx: 800, heightPx: 240 }, vp, h.crdt);
    const geom = activeClipGeometry(view, long, asset, EMPTY_CLIP_EDITOR_DRAFT);
    expect(geom.leftX).toBeGreaterThanOrEqual(0);
    expect(geom.rightX).toBeLessThanOrEqual(800);
    const canvas = document.createElement("canvas");
    drawAudioClipEditor(canvas.getContext("2d")!, {
      view,
      song: longSong,
      clips: [long],
      activeClip: long,
      track: song.tracks[long.track_id],
      peaksByHash: new Map([[asset.peaks_hash, peaks]]),
      unhydratedAssets: new Set(),
      draft: EMPTY_CLIP_EDITOR_DRAFT,
      quantizePreview: null,
      transportSample: 0,
      isEditor: true,
      hoveredHit: null,
    });
    const calls = canvasCalls(canvas);
    expect(calls.length).toBeLessThan(2_000);
    const bars = calls.filter((c) => c.op === "fillRect" && c.args[2] === 1);
    const tallest = bars.reduce((a, b) => (Number(b.args[3]) > Number(a.args[3]) ? b : a));
    expect(Number(tallest.args[3])).toBeGreaterThan(100);
    expect(Math.abs(Number(tallest.args[0]) - (geom.leftX + geom.rightX) / 2)).toBeLessThan(4);

    act(() => {
      h.controller.selectClip(clip.id);
      h.controller.showDockTab("notes");
    });
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 60)));
    const shown = canvasCalls(screen.getByTestId("audio-clip-waveform") as HTMLCanvasElement);
    expect(shown.length).toBeGreaterThan(0);
    shown.length = 0;
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 100)));
    expect(shown).toHaveLength(0);
  });
});
