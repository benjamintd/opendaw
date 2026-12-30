/**
 * MIDI Map Mode highlight, click-to-learn capture, bound tag badge, and context menu helpers (PRD 0021 §2.4).
 */

import React, { createContext, useContext, useMemo } from "react";
import type { DawController, DawUiSnapshot } from "../state/dawStore";
import {
  formatMidiSourceShort,
  midiMapTargetKey,
  type MidiMapTarget,
  type MidiMapping,
} from "../state/midiMap";
import { keepsNativeMenu, useContextMenu } from "./ContextMenu";
import { midiTargetMenuItems } from "./menus";

interface MidiMapContextValue {
  readonly mapMode: boolean;
  readonly isEditor: boolean;
  readonly learnTargetKey: string | null;
  readonly selectedTargetKey: string | null;
  readonly bindingsByTargetKey: ReadonlyMap<string, readonly MidiMapping[]>;
}

const MidiMapContext = createContext<MidiMapContextValue | null>(null);

export const MidiMapProvider: React.FC<{ snapshot: DawUiSnapshot; children: React.ReactNode }> = ({
  snapshot,
  children,
}) => {
  const { midiMapMode, role, midiLearnTarget, midiSelectedTargetKey, midiMappings } = snapshot;
  const value = useMemo<MidiMapContextValue>(() => {
    const byKey = new Map<string, MidiMapping[]>();
    for (const m of midiMappings) {
      const k = midiMapTargetKey(m.target);
      const list = byKey.get(k);
      if (list) list.push(m);
      else byKey.set(k, [m]);
    }
    return {
      mapMode: midiMapMode,
      isEditor: role === "editor",
      learnTargetKey: midiLearnTarget ? midiMapTargetKey(midiLearnTarget) : null,
      selectedTargetKey: midiSelectedTargetKey,
      bindingsByTargetKey: byKey,
    };
  }, [midiMapMode, role, midiLearnTarget, midiSelectedTargetKey, midiMappings]);

  return <MidiMapContext.Provider value={value}>{children}</MidiMapContext.Provider>;
};

export interface MidiControlState {
  readonly targetKey: string;
  readonly mapMode: boolean;
  readonly isLearning: boolean;
  readonly isSelected: boolean;
  readonly bindings: readonly MidiMapping[];
  readonly tag: string | null;
  readonly className: string;
  readonly captureProps: {
    onPointerDownCapture?: (e: React.PointerEvent) => void;
    onClickCapture?: (e: React.MouseEvent) => void;
    "data-midi-target"?: string;
    "data-midi-mapped"?: "true";
    "data-midi-learning"?: "true";
    "data-midi-selected"?: "true";
  };
}

/**
 * Returns MIDI Map Mode visual classes, click-to-learn capture props, and badge text for `target`.
 * Outside MIDI Map Mode (and when not actively learning this target), adds zero event overhead.
 */
export function useMidiMapControl(controller: DawController, target: MidiMapTarget): MidiControlState {
  const ctx = useContext(MidiMapContext);
  const targetKey = midiMapTargetKey(target);

  let mapMode: boolean;
  let isEditor: boolean;
  let learnTargetKey: string | null;
  let selectedTargetKey: string | null;
  let bindings: readonly MidiMapping[];

  if (ctx) {
    mapMode = ctx.mapMode;
    isEditor = ctx.isEditor;
    learnTargetKey = ctx.learnTargetKey;
    selectedTargetKey = ctx.selectedTargetKey;
    bindings = ctx.bindingsByTargetKey.get(targetKey) ?? EMPTY_BINDINGS;
  } else if (typeof controller?.getSnapshot === "function") {
    const snap = controller.getSnapshot();
    mapMode = snap.midiMapMode;
    isEditor = snap.role === "editor";
    learnTargetKey = snap.midiLearnTarget ? midiMapTargetKey(snap.midiLearnTarget) : null;
    selectedTargetKey = snap.midiSelectedTargetKey;
    bindings = snap.midiMappings.filter((m) => midiMapTargetKey(m.target) === targetKey);
  } else {
    mapMode = false;
    isEditor = false;
    learnTargetKey = null;
    selectedTargetKey = null;
    bindings = EMPTY_BINDINGS;
  }

  const active = mapMode && isEditor;
  const isLearning = isEditor && learnTargetKey === targetKey;
  const isSelected = active && selectedTargetKey === targetKey;

  let tag: string | null = null;
  if (isLearning) {
    tag = "Listening…";
  } else if (active && bindings.length > 0) {
    const first = formatMidiSourceShort(bindings[0].source);
    tag = bindings.length > 1 ? `${first} +${bindings.length - 1}` : first;
  }

  const classes: string[] = [];
  if (active || isLearning) classes.push("daw-midi-target");
  if (active && bindings.length > 0) classes.push("daw-midi-target--mapped");
  if (isSelected) classes.push("daw-midi-target--selected");
  if (isLearning) classes.push("daw-midi-target--learning");

  const captureProps: MidiControlState["captureProps"] = active
    ? {
        "data-midi-target": targetKey,
        "data-midi-mapped": bindings.length > 0 ? "true" : undefined,
        "data-midi-learning": isLearning ? "true" : undefined,
        "data-midi-selected": isSelected ? "true" : undefined,
        onPointerDownCapture: (e: React.PointerEvent) => {
          if (e.button !== 0) return;
          e.preventDefault();
          e.stopPropagation();
          controller.selectMidiTarget(target);
        },
        onClickCapture: (e: React.MouseEvent) => {
          e.preventDefault();
          e.stopPropagation();
        },
      }
    : isLearning
      ? {
          "data-midi-target": targetKey,
          "data-midi-learning": "true",
        }
      : {};

  return {
    targetKey,
    mapMode: active,
    isLearning,
    isSelected,
    bindings,
    tag,
    className: classes.join(" "),
    captureProps,
  };
}

const EMPTY_BINDINGS: readonly MidiMapping[] = [];

/** Compact floating tag rendered over a control when bound (in MIDI Map Mode) or actively learning. */
export const MidiBadge: React.FC<{ state: MidiControlState }> = ({ state }) => {
  if (!state.tag) return null;
  return (
    <span
      className={`daw-midi-badge ${state.isLearning ? "daw-midi-badge--learning" : ""}`}
      data-testid={`midi-badge-${state.targetKey}`}
      aria-hidden="true"
    >
      {state.tag}
    </span>
  );
};

/** Right-click handler for non-automatable MIDI-mappable controls (Mute/Solo/Arm/Bypass/Transport). */
export function useMidiTargetMenu(controller: DawController, target: MidiMapTarget): (e: React.MouseEvent) => void {
  const openMenu = useContextMenu();
  return (e) => {
    if (keepsNativeMenu(e.target)) return;
    const items = midiTargetMenuItems(controller, target);
    if (items.length === 0) return;
    e.preventDefault();
    e.stopPropagation();
    openMenu(e, items);
  };
}
