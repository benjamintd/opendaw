/** Chromatic tuner for the armed input (PRD 0014 §2.1). It listens for as long as it is mounted. */

import React, { useEffect, useRef } from "react";
import { MAX_TUNER_A4_HZ, MIN_TUNER_A4_HZ, type DawController, type DawUiSnapshot } from "../state/dawStore";
import { pitchName } from "../state/notes";
import { Select } from "./controls/Select";
import { PanelRow, PanelSection } from "./PanelSection";

const A4_PITCH = 69;
const IN_TUNE_CENTS = 3;
const NEAR_CENTS = 15;
const A4_CHOICES = Array.from({ length: MAX_TUNER_A4_HZ - MIN_TUNER_A4_HZ + 1 }, (_, i) => MIN_TUNER_A4_HZ + i);

export interface TunerNote {
  name: string;
  /** Whole cents from the note, -50..=50. */
  cents: number;
  tone: "in" | "near" | "off";
}

/** The nearest note, or `null` below the lowest one that has a name (C-1). */
export function nearestNote(hz: number, a4Hz: number): TunerNote | null {
  const exact = A4_PITCH + 12 * Math.log2(hz / a4Hz);
  const pitch = Math.round(exact);
  if (!(pitch >= 0)) return null;
  const offset = (exact - pitch) * 100;
  const tone = Math.abs(offset) <= IN_TUNE_CENTS ? "in" : Math.abs(offset) <= NEAR_CENTS ? "near" : "off";
  // `+ 0` turns -0 into 0.
  return { name: pitchName(pitch), cents: Math.round(offset) + 0, tone };
}

const signed = (cents: number) => `${cents > 0 ? "+" : ""}${cents}¢`;

export const Tuner: React.FC<{ controller: DawController; snapshot: DawUiSnapshot }> = ({ controller, snapshot }) => {
  const a4Hz = snapshot.tunerA4Hz;
  const rootRef = useRef<HTMLDivElement | null>(null);
  const noteRef = useRef<HTMLSpanElement | null>(null);
  const needleRef = useRef<HTMLSpanElement | null>(null);
  const centsRef = useRef<HTMLSpanElement | null>(null);
  const hzRef = useRef<HTMLSpanElement | null>(null);

  // Up to 66 readings a second go straight to the DOM, like the meters.
  useEffect(() => {
    const show = (hz: number | null) => {
      const note = hz === null ? null : nearestNote(hz, a4Hz);
      if (!rootRef.current || !noteRef.current || !needleRef.current || !centsRef.current || !hzRef.current) return;
      rootRef.current.dataset.tone = note?.tone ?? "none";
      noteRef.current.textContent = note?.name ?? "";
      centsRef.current.textContent = note ? signed(note.cents) : "";
      hzRef.current.textContent = note && hz !== null ? `${hz.toFixed(1)} Hz` : "";
      if (note) needleRef.current.style.left = `${50 + note.cents}%`;
    };
    show(null);
    return controller.audio.listenToTuner(show);
  }, [controller, a4Hz]);

  return (
    <PanelSection title="Tuner">
      <div ref={rootRef} className="daw-tuner" data-tone="none" data-testid="tuner">
        <span ref={noteRef} className="daw-tuner__note" data-testid="tuner-note" />
        <div className="daw-tuner__scale">
          <span ref={needleRef} className="daw-tuner__needle" />
        </div>
        <span ref={centsRef} className="daw-tuner__cents" data-testid="tuner-cents" />
        <span ref={hzRef} className="daw-tuner__hz" data-testid="tuner-hz" />
        <span className="daw-tuner__idle">Play a note</span>
      </div>
      <PanelRow label="A4">
        <Select
          label="Tuner A4 reference"
          value={a4Hz}
          onChange={(hz) => controller.setTunerA4Hz(hz)}
          options={A4_CHOICES.map((hz) => ({ value: hz, label: `${hz} Hz` }))}
        />
      </PanelRow>
    </PanelSection>
  );
};
