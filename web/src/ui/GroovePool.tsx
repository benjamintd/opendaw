/** The grooves of the song, with their settings, at the bottom of the browser pane (PRD 0020 §2.6). */

import React, { useState } from "react";
import type { EntityId, GrooveDto, SongStateDto } from "../contracts";
import type { DawController, DawUiSnapshot } from "../state/dawStore";
import { endDrag, startDrag } from "../state/dragSession";
import {
  GROOVE_BASES,
  GROOVE_PARAMS,
  assignedGroove,
  poolGrooves,
  targetTrack,
  type GrooveTarget,
} from "../state/grooves";
import { orderedTracks } from "../state/tracks";
import { useContextMenu, type MenuItem } from "./ContextMenu";
import { Icon } from "./controls";
import { SegmentedControl } from "./controls/SegmentedControl";
import { Select } from "./controls/Select";
import { Slider } from "./controls/Slider";
import { RenameInput } from "./InlineRename";
import { formatPercent } from "./meters";
import "./grooves.css";

export interface GroovePoolState {
  open: boolean;
  /** The groove whose settings are shown. */
  editedId: EntityId | null;
  /** Grooves that are picked go to the song, not to the selected track. */
  forSong: boolean;
}

interface GroovePoolProps {
  controller: DawController;
  snapshot: DawUiSnapshot;
  target: GrooveTarget;
  state: GroovePoolState;
  setState(state: GroovePoolState): void;
}

const TARGETS = [
  { value: "track", label: "Track" },
  { value: "song", label: "Song" },
] as const;

/** Who plays the groove by choice. The tracks that inherit it from the song are not counted. */
function usesOf(song: SongStateDto, id: EntityId): string {
  const tracks = orderedTracks(song).filter((t) => t.groove_mode.type === "custom" && t.groove_mode.value === id).length;
  return [
    ...(song.meta.default_groove_id === id ? ["Song"] : []),
    ...(tracks > 0 ? [`${tracks} ${tracks === 1 ? "track" : "tracks"}`] : []),
  ].join(" · ");
}

export const GroovePool: React.FC<GroovePoolProps> = ({ controller, snapshot, target, state, setState }) => {
  const { grooves } = controller;
  const { song } = snapshot;
  const isEditor = snapshot.role === "editor";
  const openMenu = useContextMenu();
  const [renamingId, setRenamingId] = useState<EntityId | null>(null);
  const pool = poolGrooves(song);
  const used = assignedGroove(song, target);
  const track = targetTrack(song, target);

  const menuItems = ({ id }: GrooveDto): MenuItem[] => [
    {
      label: track ? `Use on ${track.name}` : target.kind === "song" ? "Use for the song" : "Use on a track",
      checked: used?.id === id,
      disabled: !isEditor || (target.kind === "track" && !track),
      onSelect: () => void grooves.apply({ grooveId: id }, target),
    },
    ...(song.meta.default_groove_id === id
      ? [{ label: "Remove from the song", disabled: !isEditor, onSelect: () => void grooves.clearSongGroove() }]
      : []),
    { kind: "separator" },
    { label: "Rename", disabled: !isEditor, onSelect: () => setRenamingId(id) },
    { label: "Delete", disabled: !isEditor, onSelect: () => void grooves.delete(id) },
  ];

  return (
    <section className="daw-groove-pool" aria-label="Groove pool" data-testid="groove-pool">
      <div className="daw-groove-pool__bar">
        <button
          type="button"
          className="daw-groove-pool__toggle"
          aria-expanded={state.open}
          onClick={() => setState({ ...state, open: !state.open })}
        >
          <span className={`daw-presets__chevron ${state.open ? "" : "daw-presets__chevron--closed"}`}>
            <Icon name="chevron" />
          </span>
          Groove Pool
        </button>
        {isEditor && (
          <SegmentedControl
            label="Groove goes to"
            size="sm"
            segments={TARGETS}
            value={state.forSong ? "song" : "track"}
            onChange={(to) => setState({ ...state, forSong: to === "song" })}
          />
        )}
      </div>
      {state.open && pool.length > 0 && (
        <div className="daw-groove-pool__list">
          {pool.map((groove) => {
            const isEdited = state.editedId === groove.id;
            return (
              <div key={groove.id} role="group" aria-label={groove.name}>
                {renamingId === groove.id ? (
                  <div className="daw-presets__row daw-groove-pool__row">
                    <RenameInput
                      value={groove.name}
                      ariaLabel={`Rename ${groove.name}`}
                      className="daw-presets__rename"
                      onCommit={(name) => void grooves.rename(groove.id, name)}
                      onClose={() => setRenamingId(null)}
                    />
                  </div>
                ) : (
                  <div
                    className={`daw-presets__row daw-groove-pool__row ${used?.id === groove.id ? "daw-presets__row--loaded" : ""}`}
                    draggable={isEditor}
                    onDragStart={(e) => {
                      if (e.dataTransfer) e.dataTransfer.effectAllowed = "copy";
                      startDrag({ kind: "groove", name: groove.name, grooveId: groove.id }, e.dataTransfer);
                    }}
                    onDragEnd={() => endDrag()}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      openMenu(e, menuItems(groove));
                    }}
                  >
                    <button
                      type="button"
                      className="daw-groove-pool__toggle daw-presets__name"
                      aria-expanded={isEdited}
                      onClick={() => setState({ ...state, editedId: isEdited ? null : groove.id })}
                    >
                      <span className={`daw-presets__chevron ${isEdited ? "" : "daw-presets__chevron--closed"}`}>
                        <Icon name="chevron" />
                      </span>
                      <span className="daw-ellipsis" data-tip={groove.name.length > 18 ? groove.name : undefined}>
                        {groove.name}
                      </span>
                    </button>
                    <span className="daw-presets__count">{usesOf(song, groove.id)}</span>
                    <button
                      type="button"
                      className="daw-presets__more"
                      aria-label={`${groove.name} menu`}
                      onClick={(e) => openMenu(e, menuItems(groove), e.currentTarget)}
                    >
                      ⋯
                    </button>
                  </div>
                )}
                {isEdited && <GrooveSettings controller={controller} groove={groove} disabled={!isEditor} />}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
};

const GrooveSettings: React.FC<{ controller: DawController; groove: GrooveDto; disabled: boolean }> = ({
  controller: { grooves },
  groove,
  disabled,
}) => (
  <div className="daw-groove-settings">
    <span>Base</span>
    <Select
      size="sm"
      label="Base"
      options={GROOVE_BASES}
      value={groove.base_ticks}
      disabled={disabled}
      onChange={(ticks) => void grooves.setBase(groove.id, ticks)}
    />
    {GROOVE_PARAMS.map(({ key, label, min, max, defaultPct }) => (
      <React.Fragment key={key}>
        <span>{label}</span>
        <Slider
          label={label}
          min={min}
          max={max}
          step={1}
          defaultValue={defaultPct}
          value={groove[key] / 100}
          disabled={disabled}
          formatValue={formatPercent}
          showValue
          onChange={(percent) => grooves.dragParam(groove.id, key, percent)}
          onEnd={() => void grooves.release()}
        />
      </React.Fragment>
    ))}
  </div>
);
