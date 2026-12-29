/**
 * Bespoke AAA Drum Machine Editor (`daw://builtin/drums`, Ableton Push / MPC / TR-808 inspired).
 *
 * - Playable 4×4 velocity-sensitive pad matrix (`pitches 36..51`, MPC bottom-to-top layout)
 *   that auditions live through `controller.noteInput.noteOn/Off` and focuses its voice strip.
 * - Kit selector, the settings and sample of the selected pad, and the voice strips of the
 *   synthesized drums. A sound file dropped on a pad replaces its sound.
 */

import React, { useMemo, useState } from "react";
import type { EntityId, ParamDescriptorDto, PluginDescriptorDto } from "../../contracts";
import type { DawController } from "../../state/dawStore";
import { ACOUSTIC, DRUM_PADS, FIRST_PAD_PITCH } from "../../audio/shared/drumPads";
import { PAD_NAMES } from "../../state/notes";
import { padSampleKey } from "../../state/padSamples";
import { formatPan } from "../meters";
import { DrumPadPanel } from "./DrumPadPanel";
import { tracePath } from "./graphSpec";
import { KnobControl } from "./KnobControl";

type VoiceGroup = "kick" | "snare" | "hat" | "kit";

/** Standard MPC / Ableton Push bottom-to-top 4x4 pad ordering (pad 1 = Kick at bottom-left). */
const PAD_GRID_INDICES: readonly number[] = [
  12, 13, 14, 15, // Row 1 (top):    Tom 5, Crash, Tom 6, Ride
  8, 9, 10, 11,   // Row 2:          Pedal hat, Tom 3, Open hat, Tom 4
  4, 5, 6, 7,     // Row 3:          Snare 2, Tom 1, Closed hat, Tom 2
  0, 1, 2, 3,     // Row 4 (bottom): Kick, Rim, Snare, Clap
];

const SHORT_PAD_NAME: readonly string[] = [
  "Kick",
  "Rim",
  "Snare",
  "Clap",
  "Snare 2",
  "Tom 1",
  "CH Hat",
  "Tom 2",
  "Pd Hat",
  "Tom 3",
  "OH Hat",
  "Tom 4",
  "Tom 5",
  "Crash",
  "Tom 6",
  "Ride",
];

function padVoiceGroup(padIndex: number): VoiceGroup {
  if (padIndex === 0) return "kick";
  if (padIndex === 1 || padIndex === 2 || padIndex === 3 || padIndex === 4) return "snare";
  if (padIndex === 6 || padIndex === 8 || padIndex === 10 || padIndex === 13 || padIndex === 15) return "hat";
  return "kit";
}

function formatSemitones(st: number): string {
  const rounded = Math.abs(st) < 0.05 ? 0 : st;
  const sign = rounded > 0 ? "+" : "";
  return `${sign}${rounded.toFixed(1)} st`;
}

export interface DrumEditorProps {
  controller: DawController;
  trackId: EntityId;
  pluginId: string;
  descriptor: PluginDescriptorDto;
  valueOf: (param: ParamDescriptorDto) => number;
  isEditor: boolean;
  autoAccent: string | null;
}

const TRANSIENT_W = 156;
const TRANSIENT_H = 38;
const TRANSIENT_MID = TRANSIENT_H / 2;

/** Live procedural drum transient preview inspired by Ableton Live's Drum Synth. */
const DrumTransientScope: React.FC<{
  group: VoiceGroup;
  values: Record<string, number>;
}> = ({ group, values }) => {
  const path = useMemo(() => {
    const amp = TRANSIENT_H * 0.4;
    if (group === "kick") {
      const pitch = (values.kick_hz ?? 50) / 120;
      const decay = 0.15 + ((values.kick_decay_pct ?? 50) / 100) * 0.85;
      const tone = (values.kick_tone_pct ?? 40) / 100;
      return tracePath(0, TRANSIENT_W, (x) => {
        const t = x / TRANSIENT_W;
        const env = Math.exp(-t / (0.14 + decay * 0.42));
        const freq = 3 + pitch * 8 + (18 + tone * 22) * Math.exp(-t * 14);
        const wave = Math.sin(t * Math.PI * 2 * freq);
        return TRANSIENT_MID - env * wave * amp;
      });
    }
    if (group === "snare") {
      const decay = 0.15 + ((values.snare_decay_pct ?? 45) / 100) * 0.85;
      const snap = (values.snare_snap_pct ?? 60) / 100;
      return tracePath(0, TRANSIENT_W, (x) => {
        const t = x / TRANSIENT_W;
        const env = Math.exp(-t / (0.1 + decay * 0.35));
        const body = Math.sin(t * Math.PI * 2 * 14) * (1 - snap * 0.5);
        const noise = Math.sin(x * 12.9898) * Math.cos(x * 78.233) * snap;
        return TRANSIENT_MID - env * (body + noise) * amp;
      });
    }
    if (group === "hat") {
      const decay = 0.1 + ((values.hat_decay_pct ?? 35) / 100) * 0.9;
      const tone = (values.hat_tone_pct ?? 60) / 100;
      return tracePath(0, TRANSIENT_W, (x) => {
        const t = x / TRANSIENT_W;
        const env = Math.exp(-t / (0.08 + decay * 0.38));
        const shimmer = Math.sin(x * (1.7 + tone * 2.5)) * Math.cos(x * 3.1);
        return TRANSIENT_MID - env * shimmer * amp;
      });
    }
    // Tom / Kit
    const tune = ((values.tom_tune_st ?? 0) + 12) / 24;
    return tracePath(0, TRANSIENT_W, (x) => {
      const t = x / TRANSIENT_W;
      const env = Math.exp(-t / 0.32);
      const freq = 6 + tune * 14 + 10 * Math.exp(-t * 10);
      return TRANSIENT_MID - env * Math.sin(t * Math.PI * 2 * freq) * amp;
    });
  }, [group, values]);

  return (
    <svg className="daw-graph" width={TRANSIENT_W} height={TRANSIENT_H} aria-hidden="true">
      <path className="daw-graph__grid" d={`M0 ${TRANSIENT_MID}H${TRANSIENT_W}`} />
      <path className="daw-graph__curve-glow" d={path} />
      <path className="daw-graph__curve" d={path} />
      <text className="daw-graph__label" x={TRANSIENT_W - 5} y={10} textAnchor="end">
        {group.toUpperCase()}
      </text>
    </svg>
  );
};

export const DrumEditor: React.FC<DrumEditorProps> = ({
  controller,
  trackId,
  pluginId,
  descriptor,
  valueOf,
  isEditor,
  autoAccent,
}) => {
  const byKey = useMemo(() => new Map(descriptor.params.map((p) => [p.key, p])), [descriptor.params]);
  const values = useMemo(
    () => Object.fromEntries(descriptor.params.map((p) => [p.key, valueOf(p)])),
    [descriptor.params, valueOf],
  );
  const [selectedPad, setSelectedPad] = useState(0);
  const [dropPad, setDropPad] = useState<number | null>(null);
  const focusedGroup = padVoiceGroup(selectedPad);
  const padKey = DRUM_PADS[selectedPad].key;
  const kitParam = byKey.get("kit")!;
  const acoustic = Math.round(values.kit) === ACOUSTIC;
  const samples = controller.getSnapshot().song.pad_samples;
  const [activePads, setActivePads] = useState<ReadonlySet<number>>(() => new Set());

  const triggerPadDown = (padIndex: number, e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    const pitch = FIRST_PAD_PITCH + padIndex;
    const rect = e.currentTarget.getBoundingClientRect();
    // Higher hit on the pad = harder velocity (68..127), classic MPC pad feel.
    const yRatio = rect.height > 0 ? 1 - (e.clientY - rect.top) / rect.height : 0.8;
    const velocity = Math.min(127, Math.max(68, Math.round(68 + yRatio * 59)));
    controller.noteInput.noteOn(`pad:${pluginId}:${pitch}`, pitch, velocity, e.timeStamp, trackId);
    setSelectedPad(padIndex);
    setActivePads((prev) => new Set(prev).add(padIndex));
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
  };

  const triggerPadUp = (padIndex: number, e: React.PointerEvent<HTMLButtonElement>) => {
    const pitch = FIRST_PAD_PITCH + padIndex;
    controller.noteInput.noteOff(`pad:${pluginId}:${pitch}`, e.timeStamp);
    setActivePads((prev) => {
      if (!prev.has(padIndex)) return prev;
      const next = new Set(prev);
      next.delete(padIndex);
      return next;
    });
  };

  const knob = (
    key: string,
    shortLabel: string,
    size: "sm" | "md" = "sm",
    formatValue?: (v: number) => string,
  ) => {
    const param = byKey.get(key);
    if (!param) return null;
    const auto =
      autoAccent && controller.isTargetAutomated({ kind: "plugin_param", pluginId, paramId: param.param_id })
        ? autoAccent
        : null;
    return (
      <KnobControl
        key={param.param_id}
        controller={controller}
        pluginId={pluginId}
        param={param}
        value={valueOf(param)}
        disabled={!isEditor}
        shortLabel={shortLabel}
        size={size}
        automatedColor={auto}
        formatValue={formatValue}
      />
    );
  };

  return (
    <div className="daw-plugin__bay" data-testid={`drum-editor-${pluginId}`}>
      {/* 4x4 Playable Pad Matrix */}
      <div className="daw-drum-grid" role="group" aria-label="Drum Pads">
        {PAD_GRID_INDICES.map((padIndex) => {
          const pitch = FIRST_PAD_PITCH + padIndex;
          const isHit = activePads.has(padIndex);
          const hasSample = samples[padSampleKey(pluginId, padIndex)] !== undefined;
          return (
            <button
              key={pitch}
              type="button"
              className={`daw-drum-pad ${isHit ? "daw-drum-pad--hit" : ""} ${selectedPad === padIndex ? "daw-drum-pad--selected" : ""} ${dropPad === padIndex ? "daw-drum-pad--drop" : ""}`}
              aria-label={`Pad ${padIndex + 1} ${PAD_NAMES[padIndex]}`}
              data-testid={`drum-pad-${pluginId}-${pitch}`}
              data-tip={`${PAD_NAMES[padIndex]} (MIDI ${pitch})`}
              onPointerDown={(e) => triggerPadDown(padIndex, e)}
              onPointerUp={(e) => triggerPadUp(padIndex, e)}
              onPointerCancel={(e) => triggerPadUp(padIndex, e)}
              onLostPointerCapture={(e) => triggerPadUp(padIndex, e)}
              onDragOver={(e) => {
                if (!isEditor || !e.dataTransfer.types.includes("Files")) return;
                e.preventDefault();
                e.stopPropagation();
                e.dataTransfer.dropEffect = "copy";
                setDropPad(padIndex);
              }}
              onDragLeave={() => setDropPad(null)}
              onDrop={(e) => {
                const file = e.dataTransfer.files[0];
                setDropPad(null);
                if (!isEditor || !file) return;
                e.preventDefault();
                e.stopPropagation();
                setSelectedPad(padIndex);
                void controller.importPadSample(pluginId, padIndex, file);
              }}
            >
              <span className="daw-drum-pad__idx">{padIndex + 1}</span>
              {hasSample && <span className="daw-drum-pad__sample" aria-label="Own sample" />}
              <span className="daw-drum-pad__name">{SHORT_PAD_NAME[padIndex]}</span>
            </button>
          );
        })}
      </div>

      <div className="daw-plugin__section daw-drum-kit">
        <div className="daw-seg daw-seg--two" role="radiogroup" aria-label="Kit">
          {(kitParam.enum_labels ?? []).map((label, i) => (
            <button
              key={label}
              type="button"
              role="radio"
              aria-checked={(i === ACOUSTIC) === acoustic}
              className={`daw-seg__btn ${(i === ACOUSTIC) === acoustic ? "daw-seg__btn--active" : ""}`}
              disabled={!isEditor}
              onClick={() => void controller.setPluginParam(pluginId, kitParam.param_id, i)}
            >
              {label}
            </button>
          ))}
        </div>
        {!acoustic && <DrumTransientScope group={focusedGroup} values={values} />}
        <div className="daw-plugin__knob-row">
          {!acoustic && knob("tom_tune_st", "Toms", "md", formatSemitones)}
          {knob("level_db", "Level", "md")}
        </div>
      </div>

      <DrumPadPanel
        controller={controller}
        pluginId={pluginId}
        pad={selectedPad}
        isEditor={isEditor}
        chokeParam={byKey.get(`${padKey}_choke`)!}
        choke={values[`${padKey}_choke`]}
      >
        {knob(`${padKey}_gain_db`, "Gain")}
        {knob(`${padKey}_pan`, "Pan", "sm", formatPan)}
        {knob(`${padKey}_tune_st`, "Tune", "sm", formatSemitones)}
      </DrumPadPanel>

      {/* The knobs of the synthesized drums do nothing on recordings. */}
      {!acoustic && (
        <div className="daw-drum-voices">
          <div className={`daw-plugin__section ${focusedGroup === "kick" ? "daw-drum-voice--focused" : ""}`}>
            <div className="daw-plugin__section-head">
              <span>Kick</span>
            </div>
            <div className="daw-plugin__knob-grid-2">
              {knob("kick_hz", "Pitch")}
              {knob("kick_decay_pct", "Decay")}
              {knob("kick_tone_pct", "Tone")}
            </div>
          </div>

          <div className={`daw-plugin__section ${focusedGroup === "snare" ? "daw-drum-voice--focused" : ""}`}>
            <div className="daw-plugin__section-head">
              <span>Snare</span>
            </div>
            <div className="daw-plugin__knob-grid-2">
              {knob("snare_hz", "Pitch")}
              {knob("snare_decay_pct", "Decay")}
              {knob("snare_snap_pct", "Snap")}
            </div>
          </div>

          <div className={`daw-plugin__section ${focusedGroup === "hat" ? "daw-drum-voice--focused" : ""}`}>
            <div className="daw-plugin__section-head">
              <span>Hat</span>
            </div>
            <div className="daw-plugin__knob-grid-2">
              {knob("hat_hz", "Pitch")}
              {knob("hat_decay_pct", "Decay")}
              {knob("hat_tone_pct", "Tone")}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
