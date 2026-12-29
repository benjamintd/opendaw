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
    undo: vi.fn(),
    redo: vi.fn(),
    splitClip: vi.fn(),
    cycleTake: vi.fn(),
    deleteSelectedClips: vi.fn(),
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
});
