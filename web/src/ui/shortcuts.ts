/**
 * Keyboard-first DAW shortcut dispatcher (ADR 0008 §2.5).
 */

import { CANONICAL_SAMPLE_RATE_HZ, type Role, type TrackKind } from "../contracts";

export interface ShortcutContext {
  role: Role;
  sampleRateHz: number;
  selectedTrackKind: TrackKind | null;
  hasSelectedClip: boolean;
  hasSelectedNotes: boolean;
  hasSelectedAutomation?: boolean;
  notesOpen: boolean;
}

export interface ShortcutHandlers {
  togglePlayStop(): void;
  toggleRecord(): void;
  toggleRecordArm(): void;
  returnToStart(): void;
  toggleLoop(): void;
  toggleMetronome(): void;
  toggleMute(): void;
  toggleSolo(): void;
  addMarker?(): void;
  toggleAutomation?(): void;
  undo(): void;
  redo(): void;
  copySelection?(): void;
  cutSelection?(): void;
  pasteAtPlayhead?(): void;
  toggleExport?(): void;
  splitClip(): void;
  cycleTake(): void;
  toggleTakeLanes?(): void;
  /** Automation points if selected, else notes if selected, else clips. */
  deleteSelection(): void;
  quantize(): void;
  transpose(semitones: number): void;
  nudge(direction: -1 | 1): void;
  selectAllNotes(): void;
  toggleKeys(): void;
  toggleDrawMode?(): void;
  toggleMidiMapMode?(): void;
  zoomIn(): void;
  zoomOut(): void;
  toggleBrowser?(): void;
  toggleDockTab(tab: "mixer" | "fx" | "notes"): void;
}

export type ShortcutAction =
  | "toggle_play_stop"
  | "toggle_record"
  | "toggle_record_arm"
  | "return_to_start"
  | "toggle_loop"
  | "toggle_metronome"
  | "toggle_mute"
  | "toggle_solo"
  | "add_marker"
  | "toggle_automation"
  | "undo"
  | "redo"
  | "copy_selection"
  | "cut_selection"
  | "paste_selection"
  | "toggle_export"
  | "split_clip"
  | "cycle_take"
  | "toggle_take_lanes"
  | "delete_selection"
  | "quantize"
  | "transpose"
  | "nudge"
  | "select_all_notes"
  | "toggle_keys"
  | "toggle_draw_mode"
  | "toggle_midi_map_mode"
  | "zoom_in"
  | "zoom_out"
  | "toggle_browser"
  | "dock_mixer"
  | "dock_fx"
  | "dock_notes";

export function isTextInputTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as HTMLElement;
  const tag = el.tagName?.toLowerCase();
  // Sliders and checkboxes keep the focus after a click, but take no text.
  if (tag === "input") return !["range", "checkbox"].includes((el as HTMLInputElement).type);
  if (tag === "textarea" || tag === "select") return true;
  if (el.isContentEditable) return true;
  if (typeof el.getAttribute === "function") {
    const ce = el.getAttribute("contenteditable");
    if (ce === "" || ce === "true") return true;
  }
  if (typeof el.closest === "function" && el.closest('[contenteditable="true"]')) {
    return true;
  }
  return false;
}

/** Faders, menus and splitters use the arrow keys themselves. */
function usesArrowKeys(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('input, [role="slider"], [role="separator"], [role="menu"]') !== null;
}

function isInteractiveButtonTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as HTMLElement;
  const tag = el.tagName?.toLowerCase();
  if (tag === "button" || tag === "a" || tag === "input") return true;
  if (typeof el.getAttribute === "function" && el.getAttribute("role") === "button") {
    return true;
  }
  if (typeof el.closest === "function" && el.closest('button, a, [role="button"]')) {
    return true;
  }
  return false;
}

export interface KeyEventLike {
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  /** Set on auto-repeat while a key is held. */
  repeat?: boolean;
  target: EventTarget | null;
  preventDefault(): void;
}

/**
 * Resolves a keydown event against ADR 0008 §2.5 guards and invokes the
 * matching handler. Returns the dispatched action or `null` if suppressed.
 */
export function dispatchDawShortcut(
  e: KeyEventLike,
  ctx: ShortcutContext,
  handlers: ShortcutHandlers,
): ShortcutAction | null {
  // By its place on the keyboard: Option turns the letter into another character. Also closes the
  // pane while its search field has the focus.
  if ((e.metaKey || e.ctrlKey) && e.altKey && !e.shiftKey && e.code === "KeyB") {
    if (!handlers.toggleBrowser || e.repeat) return null;
    e.preventDefault();
    handlers.toggleBrowser();
    return "toggle_browser";
  }

  if (isTextInputTarget(e.target)) return null;

  const isBare = !e.metaKey && !e.ctrlKey && !e.altKey;
  const isCmdOrCtrl = (e.metaKey || e.ctrlKey) && !e.altKey;
  const keyLower = e.key.toLowerCase();

  // Cmd/Ctrl shortcuts
  if (isCmdOrCtrl) {
    if (keyLower === "z") {
      if (ctx.role !== "editor") return null;
      e.preventDefault();
      if (e.shiftKey) {
        handlers.redo();
        return "redo";
      }
      handlers.undo();
      return "undo";
    }
    if (e.ctrlKey && !e.metaKey && !e.shiftKey && keyLower === "y") {
      if (ctx.role !== "editor") return null;
      e.preventDefault();
      handlers.redo();
      return "redo";
    }
    if (keyLower === "m" && !e.shiftKey) {
      if (ctx.role !== "editor" || !handlers.toggleMidiMapMode) return null;
      e.preventDefault();
      handlers.toggleMidiMapMode();
      return "toggle_midi_map_mode";
    }
    if (keyLower === "a" && !e.shiftKey && ctx.notesOpen) {
      e.preventDefault();
      handlers.selectAllNotes();
      return "select_all_notes";
    }
    if (keyLower === "e") {
      if (ctx.role !== "editor") return null;
      if (e.shiftKey) {
        if (!handlers.toggleExport) return null;
        e.preventDefault();
        handlers.toggleExport();
        return "toggle_export";
      }
      e.preventDefault();
      handlers.splitClip();
      return "split_clip";
    }
    if (keyLower === "c" && !e.shiftKey && handlers.copySelection) {
      // Never hijack native text copy when the user has highlighted text.
      const sel = typeof globalThis.window?.getSelection === "function" ? globalThis.window.getSelection()?.toString() : "";
      if (sel && sel.length > 0) return null;
      if (!ctx.hasSelectedClip && !ctx.hasSelectedNotes && !ctx.hasSelectedAutomation) return null;
      e.preventDefault();
      handlers.copySelection();
      return "copy_selection";
    }
    if (keyLower === "x" && !e.shiftKey && handlers.cutSelection) {
      if (ctx.role !== "editor") return null;
      const sel = typeof globalThis.window?.getSelection === "function" ? globalThis.window.getSelection()?.toString() : "";
      if (sel && sel.length > 0) return null;
      if (!ctx.hasSelectedClip && !ctx.hasSelectedNotes && !ctx.hasSelectedAutomation) return null;
      e.preventDefault();
      handlers.cutSelection();
      return "cut_selection";
    }
    if (keyLower === "v" && !e.shiftKey && handlers.pasteAtPlayhead) {
      if (ctx.role !== "editor") return null;
      e.preventDefault();
      handlers.pasteAtPlayhead();
      return "paste_selection";
    }
    return null;
  }

  // Bare-key shortcuts MUST NOT fire with meta/ctrl/alt
  if (!isBare) return null;
  // Holding a key must not flip a toggle over and over; only zoom and moving notes repeat.
  if (e.repeat && !["=", "+", "-"].includes(e.key) && !e.key.startsWith("Arrow")) return null;

  if (e.key.startsWith("Arrow")) {
    if (ctx.role !== "editor" || !ctx.hasSelectedNotes || usesArrowKeys(e.target)) return null;
    e.preventDefault();
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      handlers.nudge(e.key === "ArrowLeft" ? -1 : 1);
      return "nudge";
    }
    handlers.transpose((e.key === "ArrowUp" ? 1 : -1) * (e.shiftKey ? 12 : 1));
    return "transpose";
  }

  // Space / Enter suppressed on button | a | [role="button"]
  if (e.key === " " || e.code === "Space") {
    if (e.shiftKey || isInteractiveButtonTarget(e.target)) return null;
    e.preventDefault();
    handlers.togglePlayStop();
    return "toggle_play_stop";
  }

  if (e.key === "Enter") {
    if (e.shiftKey || isInteractiveButtonTarget(e.target)) return null;
    e.preventDefault();
    handlers.returnToStart();
    return "return_to_start";
  }

  if (e.key === "0" && !e.shiftKey) {
    e.preventDefault();
    handlers.returnToStart();
    return "return_to_start";
  }

  if (keyLower === "r") {
    if (ctx.role !== "editor") return null;
    if (e.shiftKey) {
      if (ctx.selectedTrackKind !== "audio" && ctx.selectedTrackKind !== "midi") return null;
      e.preventDefault();
      handlers.toggleRecordArm();
      return "toggle_record_arm";
    }
    if (ctx.sampleRateHz !== CANONICAL_SAMPLE_RATE_HZ) return null;
    e.preventDefault();
    handlers.toggleRecord();
    return "toggle_record";
  }

  if (keyLower === "a" && !e.shiftKey) {
    if (!handlers.toggleAutomation) return null;
    e.preventDefault();
    handlers.toggleAutomation();
    return "toggle_automation";
  }

  if (keyLower === "b" && !e.shiftKey) {
    if (ctx.role !== "editor" || !handlers.toggleDrawMode) return null;
    e.preventDefault();
    handlers.toggleDrawMode();
    return "toggle_draw_mode";
  }

  if (keyLower === "l" && !e.shiftKey) {
    e.preventDefault();
    handlers.toggleLoop();
    return "toggle_loop";
  }

  if (keyLower === "k" && !e.shiftKey) {
    e.preventDefault();
    handlers.toggleMetronome();
    return "toggle_metronome";
  }

  if (keyLower === "k") {
    e.preventDefault();
    handlers.toggleKeys();
    return "toggle_keys";
  }

  if (keyLower === "q" && !e.shiftKey) {
    if (ctx.role !== "editor") return null;
    e.preventDefault();
    handlers.quantize();
    return "quantize";
  }

  if (keyLower === "m" && e.shiftKey) {
    if (ctx.role !== "editor" || !handlers.addMarker) return null;
    e.preventDefault();
    handlers.addMarker();
    return "add_marker";
  }

  if (keyLower === "m" && !e.shiftKey) {
    if (ctx.role !== "editor") return null;
    e.preventDefault();
    handlers.toggleMute();
    return "toggle_mute";
  }

  if (keyLower === "s" && !e.shiftKey) {
    if (ctx.role !== "editor" || ctx.selectedTrackKind === "master") return null;
    e.preventDefault();
    handlers.toggleSolo();
    return "toggle_solo";
  }

  if (keyLower === "t" && e.shiftKey) {
    e.preventDefault();
    handlers.toggleTakeLanes?.();
    return "toggle_take_lanes";
  }

  if (keyLower === "t" && !e.shiftKey) {
    if (ctx.role !== "editor" || !ctx.hasSelectedClip) return null;
    e.preventDefault();
    handlers.cycleTake();
    return "cycle_take";
  }

  if ((e.key === "Delete" || e.key === "Backspace") && !e.shiftKey) {
    if (ctx.role !== "editor" || (!ctx.hasSelectedClip && !ctx.hasSelectedNotes && !ctx.hasSelectedAutomation)) {
      return null;
    }
    e.preventDefault();
    handlers.deleteSelection();
    return "delete_selection";
  }

  if (e.key === "=" || e.key === "+") {
    e.preventDefault();
    handlers.zoomIn();
    return "zoom_in";
  }

  if (e.key === "-" && !e.shiftKey) {
    e.preventDefault();
    handlers.zoomOut();
    return "zoom_out";
  }

  if (e.key === "1" && !e.shiftKey) {
    e.preventDefault();
    handlers.toggleDockTab("mixer");
    return "dock_mixer";
  }

  if (e.key === "2" && !e.shiftKey) {
    e.preventDefault();
    handlers.toggleDockTab("fx");
    return "dock_fx";
  }

  if (e.key === "3" && !e.shiftKey) {
    e.preventDefault();
    handlers.toggleDockTab("notes");
    return "dock_notes";
  }

  return null;
}
