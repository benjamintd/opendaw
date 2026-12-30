import { describe, expect, it, vi } from "vitest";
import {
  dispatchDawShortcut,
  type KeyEventLike,
  type ShortcutContext,
  type ShortcutHandlers,
} from "./shortcuts";

function makeHandlers(): ShortcutHandlers {
  return {
    togglePlayStop: vi.fn(),
    toggleRecord: vi.fn(),
    toggleRecordArm: vi.fn(),
    returnToStart: vi.fn(),
    toggleLoop: vi.fn(),
    toggleMetronome: vi.fn(),
    toggleMute: vi.fn(),
    toggleSolo: vi.fn(),
    addMarker: vi.fn(),
    toggleAutomation: vi.fn(),
    undo: vi.fn(),
    redo: vi.fn(),
    splitClip: vi.fn(),
    cycleTake: vi.fn(),
    deleteSelection: vi.fn(),
    quantize: vi.fn(),
    transpose: vi.fn(),
    nudge: vi.fn(),
    selectAllNotes: vi.fn(),
    toggleKeys: vi.fn(),
    toggleDrawMode: vi.fn(),
    toggleMidiMapMode: vi.fn(),
    zoomIn: vi.fn(),
    zoomOut: vi.fn(),
    toggleDockTab: vi.fn(),
  };
}

function makeKey(partial: Partial<KeyEventLike> & { key: string }): KeyEventLike {
  return {
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    target: document.body,
    preventDefault: vi.fn(),
    ...partial,
  };
}

const EDITOR_CTX: ShortcutContext = {
  role: "editor",
  sampleRateHz: 48_000,
  selectedTrackKind: "audio",
  hasSelectedClip: true,
  hasSelectedNotes: false,
  notesOpen: false,
};

describe("Keyboard Shortcuts Dispatcher (ADR 0008 §2.5)", () => {
  it("suppresses all shortcuts inside input, textarea, select, and contenteditable", () => {
    const handlers = makeHandlers();
    const input = document.createElement("input");
    const textarea = document.createElement("textarea");
    const select = document.createElement("select");
    const ce = document.createElement("div");
    ce.setAttribute("contenteditable", "true");

    for (const target of [input, textarea, select, ce]) {
      expect(dispatchDawShortcut(makeKey({ key: " ", target }), EDITOR_CTX, handlers)).toBeNull();
      expect(dispatchDawShortcut(makeKey({ key: "r", target }), EDITOR_CTX, handlers)).toBeNull();
      expect(
        dispatchDawShortcut(makeKey({ key: "z", metaKey: true, target }), EDITOR_CTX, handlers),
      ).toBeNull();
    }
    expect(handlers.togglePlayStop).not.toHaveBeenCalled();
    expect(handlers.toggleRecord).not.toHaveBeenCalled();
    expect(handlers.undo).not.toHaveBeenCalled();
  });

  it("suppresses Space and Enter when focus is on button, a, or role=button", () => {
    const handlers = makeHandlers();
    const btn = document.createElement("button");
    const link = document.createElement("a");
    const roleBtn = document.createElement("div");
    roleBtn.setAttribute("role", "button");

    for (const target of [btn, link, roleBtn]) {
      expect(dispatchDawShortcut(makeKey({ key: " ", target }), EDITOR_CTX, handlers)).toBeNull();
      expect(
        dispatchDawShortcut(makeKey({ key: "Enter", target }), EDITOR_CTX, handlers),
      ).toBeNull();
      // Other bare shortcuts still work on buttons
      expect(dispatchDawShortcut(makeKey({ key: "l", target }), EDITOR_CTX, handlers)).toBe(
        "toggle_loop",
      );
    }
    expect(handlers.togglePlayStop).not.toHaveBeenCalled();
    expect(handlers.returnToStart).not.toHaveBeenCalled();
  });

  it("requires !meta && !ctrl && !alt on bare keys so browser shortcuts pass through", () => {
    const handlers = makeHandlers();
    expect(dispatchDawShortcut(makeKey({ key: "r", metaKey: true }), EDITOR_CTX, handlers)).toBeNull();
    expect(dispatchDawShortcut(makeKey({ key: "s", ctrlKey: true }), EDITOR_CTX, handlers)).toBeNull();
    expect(dispatchDawShortcut(makeKey({ key: "l", metaKey: true }), EDITOR_CTX, handlers)).toBeNull();
    expect(dispatchDawShortcut(makeKey({ key: "1", metaKey: true }), EDITOR_CTX, handlers)).toBeNull();
    expect(dispatchDawShortcut(makeKey({ key: "m", altKey: true }), EDITOR_CTX, handlers)).toBeNull();
  });

  it("distinguishes R (Record, 48 kHz only) vs Shift+R (Arm audio track only)", () => {
    const handlers = makeHandlers();
    expect(dispatchDawShortcut(makeKey({ key: "r" }), EDITOR_CTX, handlers)).toBe("toggle_record");
    expect(dispatchDawShortcut(makeKey({ key: "R", shiftKey: true }), EDITOR_CTX, handlers)).toBe(
      "toggle_record_arm",
    );

    // 44.1 kHz suppresses Record, but Shift+R arming still works
    const mismatchCtx: ShortcutContext = { ...EDITOR_CTX, sampleRateHz: 44_100 };
    expect(dispatchDawShortcut(makeKey({ key: "r" }), mismatchCtx, handlers)).toBeNull();
    expect(dispatchDawShortcut(makeKey({ key: "R", shiftKey: true }), mismatchCtx, handlers)).toBe(
      "toggle_record_arm",
    );

    // Bus / Master cannot be armed; Master cannot be soloed
    const masterCtx: ShortcutContext = { ...EDITOR_CTX, selectedTrackKind: "master" };
    expect(dispatchDawShortcut(makeKey({ key: "R", shiftKey: true }), masterCtx, handlers)).toBeNull();
    expect(dispatchDawShortcut(makeKey({ key: "s" }), masterCtx, handlers)).toBeNull();
  });

  it("suppresses all mutating shortcuts for viewer while allowing playback/view shortcuts", () => {
    const handlers = makeHandlers();
    const viewerCtx: ShortcutContext = { ...EDITOR_CTX, role: "viewer" };

    expect(dispatchDawShortcut(makeKey({ key: "r" }), viewerCtx, handlers)).toBeNull();
    expect(dispatchDawShortcut(makeKey({ key: "R", shiftKey: true }), viewerCtx, handlers)).toBeNull();
    expect(dispatchDawShortcut(makeKey({ key: "m" }), viewerCtx, handlers)).toBeNull();
    expect(dispatchDawShortcut(makeKey({ key: "s" }), viewerCtx, handlers)).toBeNull();
    expect(dispatchDawShortcut(makeKey({ key: "z", metaKey: true }), viewerCtx, handlers)).toBeNull();
    expect(dispatchDawShortcut(makeKey({ key: "y", ctrlKey: true }), viewerCtx, handlers)).toBeNull();
    expect(dispatchDawShortcut(makeKey({ key: "e", ctrlKey: true }), viewerCtx, handlers)).toBeNull();
    expect(dispatchDawShortcut(makeKey({ key: "Delete" }), viewerCtx, handlers)).toBeNull();

    // Non-mutating allowed
    expect(dispatchDawShortcut(makeKey({ key: " " }), viewerCtx, handlers)).toBe("toggle_play_stop");
    expect(dispatchDawShortcut(makeKey({ key: "a" }), viewerCtx, handlers)).toBe("toggle_automation");
    expect(dispatchDawShortcut(makeKey({ key: "a", metaKey: true }), viewerCtx, handlers)).toBeNull();
    expect(dispatchDawShortcut(makeKey({ key: "=" }), viewerCtx, handlers)).toBe("zoom_in");
    expect(dispatchDawShortcut(makeKey({ key: "+" }), viewerCtx, handlers)).toBe("zoom_in");
    expect(dispatchDawShortcut(makeKey({ key: "-" }), viewerCtx, handlers)).toBe("zoom_out");
    expect(dispatchDawShortcut(makeKey({ key: "1" }), viewerCtx, handlers)).toBe("dock_mixer");
    expect(dispatchDawShortcut(makeKey({ key: "2" }), viewerCtx, handlers)).toBe("dock_fx");
  });

  it("supports Ctrl+Y redo and Cmd/Ctrl+Shift+Z redo", () => {
    const handlers = makeHandlers();
    expect(dispatchDawShortcut(makeKey({ key: "y", ctrlKey: true }), EDITOR_CTX, handlers)).toBe(
      "redo",
    );
    expect(
      dispatchDawShortcut(makeKey({ key: "z", metaKey: true, shiftKey: true }), EDITOR_CTX, handlers),
    ).toBe("redo");
    expect(handlers.redo).toHaveBeenCalledTimes(2);
  });

  it("moves, quantizes and selects notes, and only when there are some", () => {
    const handlers = makeHandlers();
    const press = (extra: Parameters<typeof makeKey>[0], ctx = {}) =>
      dispatchDawShortcut(makeKey(extra), { ...EDITOR_CTX, hasSelectedNotes: true, notesOpen: true, ...ctx }, handlers);
    expect(press({ key: "ArrowUp" })).toBe("transpose");
    expect(press({ key: "ArrowDown", shiftKey: true })).toBe("transpose");
    expect(press({ key: "ArrowLeft", repeat: true })).toBe("nudge");
    expect(handlers.transpose).toHaveBeenNthCalledWith(1, 1);
    expect(handlers.transpose).toHaveBeenNthCalledWith(2, -12);
    expect(handlers.nudge).toHaveBeenCalledWith(-1);
    expect(press({ key: "ArrowUp" }, { hasSelectedNotes: false })).toBeNull();
    const fader = document.createElement("div");
    fader.setAttribute("role", "slider");
    expect(press({ key: "ArrowUp", target: fader })).toBeNull();
    expect(press({ key: "q" })).toBe("quantize");
    expect(press({ key: "q" }, { role: "viewer" })).toBeNull();
    expect(press({ key: "a", metaKey: true })).toBe("select_all_notes");
    expect(press({ key: "a", metaKey: true }, { notesOpen: false })).toBeNull();
    expect(press({ key: "K", shiftKey: true })).toBe("toggle_keys");
    expect(press({ key: "3" })).toBe("dock_notes");
  });

  it("still works after a slider was used, but leaves it its arrow keys", () => {
    const handlers = makeHandlers();
    const range = document.createElement("input");
    range.type = "range";
    const ctx = { ...EDITOR_CTX, hasSelectedNotes: true };
    expect(dispatchDawShortcut(makeKey({ key: "q", target: range }), ctx, handlers)).toBe("quantize");
    expect(dispatchDawShortcut(makeKey({ key: "ArrowLeft", target: range }), ctx, handlers)).toBeNull();
  });

  it("copies and cuts a selection of automation points", () => {
    const handlers = { ...makeHandlers(), copySelection: vi.fn(), cutSelection: vi.fn() };
    const none = { ...EDITOR_CTX, hasSelectedClip: false };
    const points = { ...none, hasSelectedAutomation: true };
    const press = (key: string, ctx: ShortcutContext) => dispatchDawShortcut(makeKey({ key, metaKey: true }), ctx, handlers);
    expect([press("c", none), press("x", none)]).toEqual([null, null]);
    expect([press("c", points), press("x", points)]).toEqual(["copy_selection", "cut_selection"]);
    expect(press("x", { ...points, role: "viewer" })).toBeNull();
    expect(handlers.copySelection).toHaveBeenCalledTimes(1);
    expect(handlers.cutSelection).toHaveBeenCalledTimes(1);
  });

  it("toggles MIDI Map Mode on Cmd/Ctrl+M for editors only", () => {
    const handlers = makeHandlers();
    expect(dispatchDawShortcut(makeKey({ key: "m", metaKey: true }), EDITOR_CTX, handlers)).toBe("toggle_midi_map_mode");
    expect(dispatchDawShortcut(makeKey({ key: "m", ctrlKey: true }), EDITOR_CTX, handlers)).toBe("toggle_midi_map_mode");
    expect(dispatchDawShortcut(makeKey({ key: "m", metaKey: true, shiftKey: true }), EDITOR_CTX, handlers)).toBeNull();
    expect(dispatchDawShortcut(makeKey({ key: "m", metaKey: true }), { ...EDITOR_CTX, role: "viewer" }, handlers)).toBeNull();
    expect(handlers.toggleMidiMapMode).toHaveBeenCalledTimes(2);
  });

  it("adds a marker on Shift+M for editors only", () => {
    const handlers = makeHandlers();
    expect(dispatchDawShortcut(makeKey({ key: "M", shiftKey: true }), EDITOR_CTX, handlers)).toBe("add_marker");
    expect(handlers.addMarker).toHaveBeenCalledTimes(1);
    expect(handlers.toggleMute).not.toHaveBeenCalled();
    expect(
      dispatchDawShortcut(makeKey({ key: "M", shiftKey: true }), { ...EDITOR_CTX, role: "viewer" }, handlers),
    ).toBeNull();
    expect(handlers.addMarker).toHaveBeenCalledTimes(1);
  });

  it("toggles Draw Mode on bare B for editors only, suppresses repeats and modifiers, and keeps Cmd+Opt+B for browser", () => {
    const handlers = { ...makeHandlers(), toggleBrowser: vi.fn() };
    expect(dispatchDawShortcut(makeKey({ key: "b", code: "KeyB" }), EDITOR_CTX, handlers)).toBe("toggle_draw_mode");
    expect(handlers.toggleDrawMode).toHaveBeenCalledTimes(1);

    // Auto-repeat while held must not re-fire
    expect(dispatchDawShortcut(makeKey({ key: "b", code: "KeyB", repeat: true }), EDITOR_CTX, handlers)).toBeNull();
    // Modifiers & Shift suppressed
    expect(dispatchDawShortcut(makeKey({ key: "B", code: "KeyB", shiftKey: true }), EDITOR_CTX, handlers)).toBeNull();
    expect(dispatchDawShortcut(makeKey({ key: "b", code: "KeyB", metaKey: true }), EDITOR_CTX, handlers)).toBeNull();
    expect(dispatchDawShortcut(makeKey({ key: "b", code: "KeyB", ctrlKey: true }), EDITOR_CTX, handlers)).toBeNull();
    expect(dispatchDawShortcut(makeKey({ key: "b", code: "KeyB", altKey: true }), EDITOR_CTX, handlers)).toBeNull();
    // Viewer cannot draw
    expect(
      dispatchDawShortcut(makeKey({ key: "b", code: "KeyB" }), { ...EDITOR_CTX, role: "viewer" }, handlers),
    ).toBeNull();
    // Text inputs suppress B
    const input = document.createElement("input");
    expect(dispatchDawShortcut(makeKey({ key: "b", code: "KeyB", target: input }), EDITOR_CTX, handlers)).toBeNull();
    expect(handlers.toggleDrawMode).toHaveBeenCalledTimes(1);

    // Cmd+Opt+B still toggles the preset browser
    expect(
      dispatchDawShortcut(makeKey({ key: "∫", code: "KeyB", metaKey: true, altKey: true }), EDITOR_CTX, handlers),
    ).toBe("toggle_browser");
    expect(handlers.toggleBrowser).toHaveBeenCalledTimes(1);
  });
});
