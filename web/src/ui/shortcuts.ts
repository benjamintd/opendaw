/**
 * Keyboard-first DAW shortcut dispatcher (ADR 0008 §2.5).
 */

import { CANONICAL_SAMPLE_RATE_HZ, type Role, type TrackKind } from "../contracts";

export interface ShortcutContext {
  role: Role;
  sampleRateHz: number;
  selectedTrackKind: TrackKind | null;
  hasSelectedClip: boolean;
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
  undo(): void;
  redo(): void;
  splitClip(): void;
  cycleTake(): void;
  deleteSelectedClips(): void;
  zoomIn(): void;
  zoomOut(): void;
  toggleDockTab(tab: "mixer" | "fx"): void;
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
  | "undo"
  | "redo"
  | "split_clip"
  | "cycle_take"
  | "delete_selected_clips"
  | "zoom_in"
  | "zoom_out"
  | "dock_mixer"
  | "dock_fx";

function isTextInputTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as HTMLElement;
  const tag = el.tagName?.toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") return true;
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

function isInteractiveButtonTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as HTMLElement;
  const tag = el.tagName?.toLowerCase();
  if (tag === "button" || tag === "a") return true;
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
    if (keyLower === "e" && !e.shiftKey) {
      if (ctx.role !== "editor") return null;
      e.preventDefault();
      handlers.splitClip();
      return "split_clip";
    }
    return null;
  }

  // Bare-key shortcuts MUST NOT fire with meta/ctrl/alt
  if (!isBare) return null;
  // Holding a key must not flip a toggle over and over; only zoom repeats.
  if (e.repeat && !["=", "+", "-"].includes(e.key)) return null;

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
      if (ctx.selectedTrackKind !== "audio") return null;
      e.preventDefault();
      handlers.toggleRecordArm();
      return "toggle_record_arm";
    }
    if (ctx.sampleRateHz !== CANONICAL_SAMPLE_RATE_HZ) return null;
    e.preventDefault();
    handlers.toggleRecord();
    return "toggle_record";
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

  if (keyLower === "t" && !e.shiftKey) {
    if (ctx.role !== "editor" || !ctx.hasSelectedClip) return null;
    e.preventDefault();
    handlers.cycleTake();
    return "cycle_take";
  }

  if ((e.key === "Delete" || e.key === "Backspace") && !e.shiftKey) {
    if (ctx.role !== "editor" || !ctx.hasSelectedClip) return null;
    e.preventDefault();
    handlers.deleteSelectedClips();
    return "delete_selected_clips";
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

  return null;
}
