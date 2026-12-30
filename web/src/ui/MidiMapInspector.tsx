/**
 * Compact MIDI Mappings Inspector shown while MIDI Map Mode is active (PRD 0021 §2.4).
 * Uses exclusively BEN-94 shared controls and ADR 0008 tokens.
 */

import React, { useMemo, useState } from "react";
import type { DawController, DawUiSnapshot } from "../state/dawStore";
import {
  formatMidiSourceFull,
  formatMidiSourceShort,
  midiMapTargetKey,
  resolveMidiTargetInfo,
  type MidiMapMode,
  type MidiMapping,
  type MidiTakeoverMode,
} from "../state/midiMap";
import { Icon } from "./controls";
import { Button, IconButton } from "./controls/Button";
import { SegmentedControl, type Segment } from "./controls/SegmentedControl";
import { Select, type SelectOption } from "./controls/Select";

const TAKEOVER_SEGMENTS: readonly Segment<MidiTakeoverMode>[] = [
  { value: "immediate", label: "Immediate", tip: "Jump directly to incoming CC position" },
  { value: "pickup", label: "Pickup", tip: "Wait until physical knob crosses current value" },
  { value: "value_scaling", label: "Scaling", tip: "Smoothly scale remaining travel until caught up" },
];

const MODE_OPTIONS: readonly SelectOption<MidiMapMode>[] = [
  { value: "absolute", label: "Absolute" },
  { value: "toggle", label: "Toggle" },
  { value: "momentary", label: "Momentary" },
  { value: "cycle", label: "Cycle" },
  { value: "jump", label: "Jump" },
];

export interface MidiMapInspectorProps {
  controller: DawController;
  snapshot: DawUiSnapshot;
}

export const MidiMapInspector: React.FC<MidiMapInspectorProps> = ({ controller, snapshot }) => {
  const [jsonPanelOpen, setJsonPanelOpen] = useState(false);
  const [jsonDraft, setJsonDraft] = useState("");
  const [jsonStatus, setJsonStatus] = useState<string | null>(null);

  const descriptors = useMemo(() => controller.crdt.getBuiltinPlugins(), [controller]);

  if (!snapshot.midiMapMode || snapshot.role !== "editor") return null;

  const { midiMappings, midiTakeoverMode, midiLearnTarget, midiSelectedTargetKey, midiStatus, midiInputs, song } =
    snapshot;

  const learnLabel = midiLearnTarget
    ? (() => {
        const info = resolveMidiTargetInfo(song, descriptors, midiLearnTarget);
        return `${info.groupLabel} · ${info.label}`;
      })()
    : null;

  const handleExport = () => {
    const json = controller.exportMidiMappingsJson();
    setJsonDraft(json);
    setJsonPanelOpen(true);
    setJsonStatus(`Exported ${midiMappings.length} mapping${midiMappings.length === 1 ? "" : "s"}`);
    void navigator.clipboard?.writeText(json).catch(() => undefined);
  };

  const handleOpenImport = () => {
    if (!jsonPanelOpen) {
      setJsonDraft("");
      setJsonStatus(null);
      setJsonPanelOpen(true);
      return;
    }
    const res = controller.importMidiMappingsJson(jsonDraft);
    if (res.ok) {
      setJsonStatus(`Imported ${res.count} mapping${res.count === 1 ? "" : "s"}`);
    } else {
      setJsonStatus(res.error ?? "Invalid JSON");
    }
  };

  return (
    <aside className="daw-midi-inspector" data-testid="midi-map-inspector" aria-label="MIDI Mappings">
      <header className="daw-midi-inspector__header">
        <div className="daw-midi-inspector__title-row">
          <span className="daw-midi-inspector__title">MIDI Mappings</span>
          <span className="daw-midi-inspector__count daw-mono">{midiMappings.length}</span>
        </div>
        <IconButton
          size="sm"
          quiet
          label="Close MIDI Map Mode"
          tip="Exit MIDI Map Mode (Cmd+M)"
          onClick={() => controller.setMidiMapMode(false)}
        >
          <Icon name="close" />
        </IconButton>
      </header>

      <div className="daw-midi-inspector__toolbar">
        <div className="daw-midi-inspector__row">
          <span className="daw-midi-inspector__label">Takeover</span>
          <SegmentedControl<MidiTakeoverMode>
            size="sm"
            label="MIDI Takeover Mode"
            segments={TAKEOVER_SEGMENTS}
            value={midiTakeoverMode}
            onChange={(mode) => controller.setMidiTakeoverMode(mode)}
          />
        </div>
        <div className="daw-midi-inspector__actions">
          {midiStatus !== "ready" && (
            <Button
              size="sm"
              disabled={midiStatus === "unsupported"}
              testId="midi-inspector-connect-btn"
              onClick={() => void controller.noteInput.connectMidi()}
            >
              {midiStatus === "unsupported" ? "No MIDI" : "Connect MIDI"}
            </Button>
          )}
          <Button size="sm" testId="midi-map-export-btn" onClick={handleExport}>
            Export
          </Button>
          <Button
            size="sm"
            testId="midi-map-import-btn"
            onClick={() => {
              setJsonPanelOpen((open) => !open);
              setJsonStatus(null);
            }}
          >
            Import
          </Button>
        </div>
      </div>

      {learnLabel && (
        <div className="daw-midi-inspector__learn" role="status" data-testid="midi-learn-banner">
          <span className="daw-ellipsis">Listening: {learnLabel}</span>
          <Button size="sm" quiet onClick={() => controller.cancelMidiLearn()}>
            Cancel
          </Button>
        </div>
      )}

      {jsonPanelOpen && (
        <div className="daw-midi-inspector__json" data-testid="midi-map-json-panel">
          <textarea
            className="daw-midi-inspector__textarea"
            aria-label="MIDI Mappings JSON"
            data-testid="midi-map-json-input"
            rows={5}
            spellCheck={false}
            placeholder="Paste MIDI map JSON…"
            value={jsonDraft}
            onChange={(e) => setJsonDraft(e.target.value)}
          />
          <div className="daw-midi-inspector__json-actions">
            <Button size="sm" testId="midi-map-apply-json-btn" onClick={handleOpenImport}>
              Apply JSON
            </Button>
            <Button size="sm" quiet onClick={() => setJsonPanelOpen(false)}>
              Done
            </Button>
            {jsonStatus && (
              <span className="daw-midi-inspector__status daw-ellipsis" data-testid="midi-map-json-status">
                {jsonStatus}
              </span>
            )}
          </div>
        </div>
      )}

      <div className="daw-midi-inspector__list" data-testid="midi-mappings-list">
        {midiMappings.length === 0 ? (
          <div className="daw-midi-inspector__empty">
            Click a highlighted control, then move a MIDI knob or press a pad.
          </div>
        ) : (
          midiMappings.map((mapping) => (
            <MappingRow
              key={mapping.id}
              controller={controller}
              snapshot={snapshot}
              mapping={mapping}
              descriptors={descriptors}
              selected={midiSelectedTargetKey === midiMapTargetKey(mapping.target)}
              midiInputs={midiInputs}
            />
          ))
        )}
      </div>
    </aside>
  );
};

const MappingRow: React.FC<{
  controller: DawController;
  snapshot: DawUiSnapshot;
  mapping: MidiMapping;
  descriptors: ReturnType<DawController["crdt"]["getBuiltinPlugins"]>;
  selected: boolean;
  midiInputs: DawUiSnapshot["midiInputs"];
}> = ({ controller, snapshot, mapping, descriptors, selected, midiInputs }) => {
  const info = resolveMidiTargetInfo(snapshot.song, descriptors, mapping.target);
  const orphaned = !info.exists;
  const minPct = Math.round(mapping.minU * 100);
  const maxPct = Math.round(mapping.maxU * 100);

  const minTip =
    info.taper && info.formatValue ? `Min: ${info.formatValue(info.taper.uToValue(mapping.minU))}` : "Min %";
  const maxTip =
    info.taper && info.formatValue ? `Max: ${info.formatValue(info.taper.uToValue(mapping.maxU))}` : "Max %";

  const showRange = info.valueKind === "continuous" || (info.valueKind === "enum" && mapping.mode !== "jump");
  const showJumpSelect = info.valueKind === "enum" && mapping.mode === "jump" && info.enumLabels;

  const commitPct = (field: "minU" | "maxU", raw: string) => {
    const n = Number(raw);
    if (!Number.isFinite(n)) return;
    controller.updateMidiMapping(mapping.id, { [field]: Math.min(100, Math.max(0, n)) / 100 });
  };

  return (
    <div
      className={`daw-midi-row ${selected ? "daw-midi-row--selected" : ""} ${orphaned ? "daw-midi-row--orphaned" : ""}`}
      data-testid={`midi-mapping-row-${mapping.id}`}
      data-orphaned={orphaned ? "true" : undefined}
      onClick={() => controller.selectMidiTarget(mapping.target)}
    >
      <div className="daw-midi-row__top">
        <span
          className="daw-midi-row__source daw-mono"
          data-tip={formatMidiSourceFull(mapping.source, midiInputs)}
        >
          Ch{mapping.source.channel} · {formatMidiSourceShort(mapping.source)}
        </span>
        <span
          className="daw-midi-row__target daw-ellipsis"
          data-tip={orphaned ? "Target deleted (undo restores mapping)" : `${info.groupLabel} · ${info.label}`}
        >
          {info.groupLabel} · {info.label}
        </span>
        <IconButton
          size="sm"
          quiet
          label={`Remove mapping ${formatMidiSourceShort(mapping.source)}`}
          tip="Remove mapping"
          testId={`midi-mapping-remove-${mapping.id}`}
          onClick={(e) => {
            e.stopPropagation();
            controller.removeMidiMapping(mapping.id);
          }}
        >
          <Icon name="close" />
        </IconButton>
      </div>
      <div className="daw-midi-row__controls" onClick={(e) => e.stopPropagation()}>
        <Select<MidiMapMode>
          size="sm"
          label={`Mode for ${info.label}`}
          testId={`midi-mapping-mode-${mapping.id}`}
          options={MODE_OPTIONS}
          value={mapping.mode}
          onChange={(mode) => controller.updateMidiMapping(mapping.id, { mode })}
        />
        {showRange && (
          <>
            <input
              type="number"
              className="daw-midi-num daw-mono"
              aria-label={`Min % for ${info.label}`}
              data-tip={minTip}
              data-testid={`midi-mapping-min-${mapping.id}`}
              min={0}
              max={100}
              value={minPct}
              onChange={(e) => commitPct("minU", e.target.value)}
            />
            <input
              type="number"
              className="daw-midi-num daw-mono"
              aria-label={`Max % for ${info.label}`}
              data-tip={maxTip}
              data-testid={`midi-mapping-max-${mapping.id}`}
              min={0}
              max={100}
              value={maxPct}
              onChange={(e) => commitPct("maxU", e.target.value)}
            />
          </>
        )}
        {showJumpSelect && info.enumLabels && (
          <Select<number>
            size="sm"
            label={`Jump target for ${info.label}`}
            testId={`midi-mapping-jump-${mapping.id}`}
            options={info.enumLabels.map((label, i) => ({ value: i, label }))}
            value={mapping.jumpIndex ?? 0}
            onChange={(jumpIndex) => controller.updateMidiMapping(mapping.id, { jumpIndex })}
          />
        )}
        <Button
          size="sm"
          on={mapping.invert}
          aria-label={`Invert ${info.label}`}
          tip="Invert range"
          testId={`midi-mapping-invert-${mapping.id}`}
          onClick={() => controller.updateMidiMapping(mapping.id, { invert: !mapping.invert })}
        >
          Inv
        </Button>
      </div>
    </div>
  );
};
