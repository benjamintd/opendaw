/**
 * An 88-key piano to play with the pointer or the keyboard. It lights up what is held anywhere
 * (here, MIDI, computer keys) and what the track's clips play. Playing changes nothing in the
 * song, so viewers can do it too.
 */

import React, { useCallback, useEffect, useRef, useState } from "react";
import type { EntityId, TelemetryView } from "../../contracts";
import type { DawController } from "../../state/dawStore";
import { isBlackKey, pitchName, trackNotes, type TrackNotes } from "../../state/notes";
import type { TimelineLink } from "../timelineLink";
import { clamp } from "./graphSpec";

const LOWEST = 21;
const HIGHEST = 108;
const WHITE_W = 9;
const WHITE_H = 108;
const BLACK_W = 6;
const BLACK_H = 68;
const MIDDLE_C = 60;
const MIN_VELOCITY = 24;
const MAX_VELOCITY = 127;
/** How long a click without a press lasts, as screen readers send it. */
const CLICK_NOTE_MS = 400;

interface PianoKey {
  pitch: number;
  isBlack: boolean;
  x: number;
}

const KEYS: readonly PianoKey[] = (() => {
  const keys: PianoKey[] = [];
  let whites = 0;
  for (let pitch = LOWEST; pitch <= HIGHEST; pitch += 1) {
    const isBlack = isBlackKey(pitch);
    keys.push({ pitch, isBlack, x: whites * WHITE_W - (isBlack ? BLACK_W / 2 : 0) });
    if (!isBlack) whites += 1;
  }
  return keys;
})();
const KEYBOARD_W = KEYS.filter((k) => !k.isBlack).length * WHITE_W;

/** The key under a point, and how hard it is hit: the nearer to the player, the harder. */
export function keyAt(x: number, y: number): { pitch: number; velocity: number } {
  const [px, py] = [clamp(x, 0, KEYBOARD_W - 1), clamp(y, 0, WHITE_H)];
  const under = (black: boolean) =>
    KEYS.find((k) => k.isBlack === black && px >= k.x && px < k.x + (black ? BLACK_W : WHITE_W));
  const black = py < BLACK_H ? under(true) : undefined;
  const { pitch } = black ?? under(false)!;
  const depth = py / (black ? BLACK_H : WHITE_H);
  return { pitch, velocity: Math.round(MIN_VELOCITY + depth * (MAX_VELOCITY - MIN_VELOCITY)) };
}

export function pitchesAt({ notes }: TrackNotes, tick: number): Set<number> {
  const pitches = new Set<number>();
  for (const n of notes) if (n.startTick <= tick && tick < n.endTick) pitches.add(n.note.pitch);
  return pitches;
}

const NOTHING: ReadonlySet<number> = new Set();

export interface MiniKeyboardProps {
  controller: DawController;
  trackId: EntityId;
  pluginId: string;
  /** Keys outside the recorded range are dimmed: they play the nearest recording, shifted. */
  lowestRoot: number;
  highestRoot: number;
  timeline: TimelineLink | null;
  /** Shown above the keys. */
  children?: React.ReactNode;
}

export const MiniKeyboard: React.FC<MiniKeyboardProps> = ({
  controller,
  trackId,
  pluginId,
  lowestRoot,
  highestRoot,
  timeline,
  children,
}) => {
  const { noteInput } = controller;
  const keysRef = useRef<HTMLDivElement | null>(null);
  const readoutRef = useRef<HTMLSpanElement | null>(null);
  const litRef = useRef(new Map<number, "live" | "song">());
  const songPitchesRef = useRef<ReadonlySet<number>>(NOTHING);
  /** What each source of presses plays, so that all of it ends with the editor. */
  const pressedRef = useRef(new Map<string, number>());
  const clickTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [focusPitch, setFocusPitch] = useState(MIDDLE_C);

  const keyElement = (pitch: number) => keysRef.current?.children[pitch - LOWEST] as HTMLElement | undefined;

  /** Touches only the keys that changed. */
  const light = useCallback(() => {
    const held = noteInput.heldPitches(trackId);
    const lit = litRef.current;
    for (const pitch of lit.keys()) {
      if (held.has(pitch) || songPitchesRef.current.has(pitch)) continue;
      lit.delete(pitch);
      keyElement(pitch)?.removeAttribute("data-lit");
    }
    for (const pitches of [held, songPitchesRef.current]) {
      for (const pitch of pitches) {
        const by = held.has(pitch) ? "live" : "song";
        if (lit.get(pitch) === by) continue;
        lit.set(pitch, by);
        keyElement(pitch)?.setAttribute("data-lit", by);
      }
    }
  }, [noteInput, trackId]);

  // The app's own frame loop, which stops with the window. Unmounting takes this off it.
  useEffect(() => {
    if (!timeline) return;
    const onFrame = (telemetry: TelemetryView) => {
      songPitchesRef.current = telemetry.isPlaying
        ? pitchesAt(
            trackNotes(controller.getSnapshot().song, trackId, controller.crdt),
            controller.crdt.sampleToTick(Math.max(0, telemetry.transportSample)),
          )
        : NOTHING;
      light();
    };
    timeline.frameListeners.add(onFrame);
    return () => void timeline.frameListeners.delete(onFrame);
  }, [timeline, controller, trackId, light]);

  const press = (source: string, pitch: number, velocity: number, timeMs: number) => {
    pressedRef.current.set(source, pitch);
    noteInput.noteOn(`keys:${pluginId}:${source}`, pitch, velocity, timeMs, trackId);
    if (readoutRef.current) readoutRef.current.textContent = `${pitchName(pitch)} · ${velocity}`;
    light();
  };
  const release = useCallback(
    (source: string, timeMs: number) => {
      if (!pressedRef.current.delete(source)) return;
      noteInput.noteOff(`keys:${pluginId}:${source}`, timeMs);
      light();
    },
    [noteInput, pluginId, light],
  );

  // The dock can close, or the track change, under a pressed key.
  useEffect(
    () => () => {
      clearTimeout(clickTimerRef.current);
      for (const source of [...pressedRef.current.keys()]) release(source, performance.now());
    },
    [release],
  );

  const keyUnder = (e: React.PointerEvent) => {
    const rect = keysRef.current!.getBoundingClientRect();
    return keyAt(e.clientX - rect.left, e.clientY - rect.top);
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const { pitch, velocity } = keyUnder(e);
    press(String(e.pointerId), pitch, velocity, e.timeStamp);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // The pointer is already gone.
    }
  };
  /** Sliding over the keys plays them. */
  const handlePointerMove = (e: React.PointerEvent) => {
    const source = String(e.pointerId);
    const playing = pressedRef.current.get(source);
    if (playing === undefined) return;
    const { pitch, velocity } = keyUnder(e);
    if (pitch !== playing) press(source, pitch, velocity, e.timeStamp);
  };
  const handlePointerEnd = (e: React.PointerEvent) => release(String(e.pointerId), e.timeStamp);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === " " || e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) press("focus", focusPitch, controller.getSnapshot().keysVelocity, e.timeStamp);
      return;
    }
    const next = {
      ArrowRight: focusPitch + 1,
      ArrowLeft: focusPitch - 1,
      ArrowUp: focusPitch + 12,
      ArrowDown: focusPitch - 12,
      Home: LOWEST,
      End: HIGHEST,
    }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    e.stopPropagation();
    if (next < LOWEST || next > HIGHEST) return;
    setFocusPitch(next);
    keyElement(next)?.focus();
  };
  const handleKeyUp = (e: React.KeyboardEvent) => {
    if (e.key !== " " && e.key !== "Enter") return;
    // Or the browser turns it into a click.
    e.preventDefault();
    release("focus", e.timeStamp);
  };

  const handleClick = (e: React.MouseEvent, pitch: number) => {
    if (e.detail !== 0) return;
    clearTimeout(clickTimerRef.current);
    press("click", pitch, controller.getSnapshot().keysVelocity, e.timeStamp);
    clickTimerRef.current = setTimeout(() => release("click", performance.now()), CLICK_NOTE_MS);
  };

  return (
    <div className="daw-keys">
      <div className="daw-keys__top">
        <span ref={readoutRef} className="daw-mono daw-keys__readout" aria-hidden="true" />
        {children}
      </div>
      <div
        ref={keysRef}
        className="daw-keys__board"
        role="group"
        aria-label="Piano keys"
        style={{ width: KEYBOARD_W, height: WHITE_H }}
        data-testid={`sampler-keys-${pluginId}`}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerEnd}
        onPointerCancel={handlePointerEnd}
        onLostPointerCapture={handlePointerEnd}
        onKeyDown={handleKeyDown}
        onKeyUp={handleKeyUp}
        onBlur={() => release("focus", performance.now())}
      >
        {KEYS.map(({ pitch, isBlack, x }) => (
          <button
            key={pitch}
            type="button"
            tabIndex={pitch === focusPitch ? 0 : -1}
            aria-label={pitchName(pitch)}
            className={`daw-keys__key ${isBlack ? "daw-keys__key--black" : ""} ${
              pitch < lowestRoot || pitch > highestRoot ? "daw-keys__key--far" : ""
            }`}
            style={{ left: x, width: isBlack ? BLACK_W : WHITE_W, height: isBlack ? BLACK_H : WHITE_H }}
            onClick={(e) => handleClick(e, pitch)}
          />
        ))}
      </div>
      <div className="daw-keys__octaves daw-mono" style={{ width: KEYBOARD_W }} aria-hidden="true">
        {KEYS.filter((k) => k.pitch % 12 === 0).map(({ pitch, x }) => (
          <span key={pitch} style={{ left: x }}>
            {pitchName(pitch)}
          </span>
        ))}
      </div>
    </div>
  );
};
