/**
 * The sound browser (PRD 0016 §2.2, 0024 §3): a searchable tree of patches and presets, by musical role or by
 * plugin. Clicking one loads it and lets it be heard. Stepping loads presets, but only plays patches.
 */

import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { PluginDescriptorDto } from "../contracts";
import type { DawController, DawUiSnapshot } from "../state/dawStore";
import {
  USER_FOLDER_KEY,
  buildPresetTree,
  isGroove,
  isPatch,
  isPresetLoaded,
  presetRows,
  presetTarget,
  type BrowserItem,
  type PresetItem,
  type PresetRow,
} from "../state/presets";
import { isPatchLoaded, patchTarget } from "../state/patches";
import { buildCategoryTree } from "../state/soundCategories";
import { endDrag, startDrag } from "../state/dragSession";
import { assignedGroove, poolGrooves, targetTrack, type GrooveTarget } from "../state/grooves";
import { SYNTH_URI } from "../state/notes";
import { useContextMenu } from "./ContextMenu";
import { Icon } from "./controls";
import { IconButton } from "./controls/Button";
import { SegmentedControl } from "./controls/SegmentedControl";
import { GroovePool, type GroovePoolState } from "./GroovePool";
import { RenameInput } from "./InlineRename";
import { TransportIcon } from "./TransportIcons";
import "./leftPane.css";

interface LeftPaneProps {
  controller: DawController;
  snapshot: DawUiSnapshot;
}

type View = "category" | "plugin";
const VIEWS = [
  { value: "category", label: "Category" },
  { value: "plugin", label: "By Plugin" },
] as const;

const rowId = (key: string) => `preset-row-${key}`;

export const LeftPane: React.FC<LeftPaneProps> = (props) => {
  // Kept here, so that closing the pane does not fold everything again.
  const [openKeys, setOpenKeys] = useState<ReadonlySet<string>>(() => new Set([SYNTH_URI]));
  const [view, setView] = useState<View>("category");
  const [query, setQuery] = useState("");
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [groovePool, setGroovePool] = useState<GroovePoolState>({ open: true, editedId: null, forSong: false });
  const { browserOpen } = props.snapshot;
  const wasOpen = useRef(browserOpen);
  // Only when the user opens it, not when the page loads with it open.
  const takeFocus = browserOpen && !wasOpen.current;
  useEffect(() => {
    wasOpen.current = browserOpen;
  }, [browserOpen]);
  if (!browserOpen) return null;
  return <Browser {...props} {...{ view, setView, openKeys, setOpenKeys, query, setQuery, activeKey, setActiveKey, takeFocus, groovePool, setGroovePool }} />;
};

interface BrowserProps extends LeftPaneProps {
  view: View;
  setView(view: View): void;
  openKeys: ReadonlySet<string>;
  setOpenKeys(keys: ReadonlySet<string>): void;
  query: string;
  setQuery(query: string): void;
  activeKey: string | null;
  setActiveKey(key: string | null): void;
  takeFocus: boolean;
  groovePool: GroovePoolState;
  setGroovePool(state: GroovePoolState): void;
}

const Browser: React.FC<BrowserProps> = ({
  controller,
  snapshot,
  view,
  setView,
  openKeys,
  setOpenKeys,
  query,
  setQuery,
  activeKey,
  setActiveKey,
  takeFocus,
  groovePool,
  setGroovePool,
}) => {
  const { presetStore, patches, auditioner } = controller;
  const { song, selectedTrackId, focusedPluginId } = snapshot;
  const isEditor = snapshot.role === "editor";
  const openMenu = useContextMenu();
  const treeRef = useRef<HTMLDivElement | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  /** Reached by holding an arrow key; loaded or played when it is released. */
  const passing = useRef<BrowserItem | null>(null);

  const userPresets = useSyncExternalStore(
    (cb) => presetStore.subscribe(cb),
    () => presetStore.getAll(),
  );
  const userPatches = useSyncExternalStore(
    (cb) => patches.store.subscribe(cb),
    () => patches.store.getAll(),
  );
  const plugins = useMemo(() => new Map(controller.crdt.getBuiltinPlugins().map((d) => [d.uri, d])), [controller]);
  const tree = useMemo(
    () =>
      view === "category"
        ? buildCategoryTree([...plugins.values()], userPresets, userPatches)
        : buildPresetTree([...plugins.values()], userPresets),
    [view, plugins, userPresets, userPatches],
  );
  const rows = useMemo(() => presetRows(tree, openKeys, query), [tree, openKeys, query]);
  const activeIdx = rows.findIndex((r) => r.key === activeKey);
  const active: PresetRow | undefined = rows[activeIdx];

  const targets = useMemo(() => {
    const byUri = new Map<string, ReturnType<typeof presetTarget>>();
    for (const d of plugins.values()) byUri.set(d.uri, presetTarget(song, { selectedTrackId, focusedPluginId }, d));
    return byUri;
  }, [plugins, song, selectedTrackId, focusedPluginId]);

  useEffect(() => {
    if (takeFocus) treeRef.current?.focus({ preventScroll: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (activeKey) document.getElementById(rowId(activeKey))?.scrollIntoView?.({ block: "nearest" });
  }, [activeKey]);

  const forPatch = patchTarget(song, selectedTrackId);

  const grooveTarget: GrooveTarget = groovePool.forSong ? { kind: "song" } : { kind: "track", trackId: selectedTrackId };
  const usedGroove = assignedGroove(song, grooveTarget);
  const hasGrooves = rows.some((r) => r.kind === "groove") || poolGrooves(song).length > 0;

  const applyGroove = async (name: string) => {
    const applied = controller.grooves.apply({ factoryName: name }, grooveTarget);
    // The song has it at once; the promise waits for the server.
    const used = assignedGroove(controller.getSnapshot().song, grooveTarget);
    if (used?.name === name) setGroovePool({ ...groovePool, editedId: used.id });
    await applied;
  };
  const load = (item: BrowserItem) => {
    passing.current = null;
    if (isGroove(item)) return void applyGroove(item.name);
    auditioner.play(item);
    if (!isEditor) return;
    if (isPatch(item)) void patches.load(item);
    else void controller.loadPreset(item);
  };
  const isSwap = (item: BrowserItem) => !isGroove(item) && !isPatch(item) && targets.get(item.pluginUri)?.kind === "plugin";
  const pass = (item: BrowserItem) => {
    passing.current = null;
    if (isSwap(item)) load(item);
    else if (!isGroove(item)) auditioner.play(item);
  };
  const isPresetOn = (item: PresetItem) => {
    const target = targets.get(item.pluginUri);
    return (
      target?.kind === "plugin" && isPresetLoaded(song, target.pluginId, plugins.get(item.pluginUri)!, item.params)
    );
  };
  const setOpen = (key: string, open: boolean) => {
    const next = new Set(openKeys);
    if (open) next.add(key);
    else next.delete(key);
    setOpenKeys(next);
  };

  /**
   * Stepping swaps the sound of a plugin in focus, but never adds or removes one: that takes Enter or a
   * click. Other sounds are only heard.
   */
  const step = (to: number, held: boolean) => {
    const row = rows[Math.max(0, Math.min(rows.length - 1, to))];
    if (!row) return;
    setActiveKey(row.key);
    passing.current = null;
    if (row.kind === "folder" || row.key === activeKey) return;
    if (held) passing.current = row.item;
    else pass(row.item);
  };
  const loadPassed = () => {
    if (passing.current) pass(passing.current);
  };

  const onTreeKeyDown = (e: React.KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    const move = { ArrowDown: activeIdx + 1, ArrowUp: activeIdx - 1, Home: 0, End: rows.length - 1 }[e.key];
    if (move !== undefined) {
      step(move, e.repeat);
    } else if (e.key === "Enter") {
      if (active?.kind === "folder") setOpen(active.key, !active.open);
      else if (active) load(active.item);
    } else if (e.key === "ArrowRight") {
      if (active?.kind === "folder") {
        if (active.open) step(activeIdx + 1, false);
        else setOpen(active.key, true);
      }
    } else if (e.key === "ArrowLeft") {
      if (active?.kind === "folder" && active.open && !query) setOpen(active.key, false);
      else if (active?.parent) setActiveKey(active.parent);
    } else if (e.key === "F2") {
      if (active && active.kind !== "folder" && active.item.userId) setRenamingId(active.item.userId);
    } else {
      return;
    }
    // Enter and the arrows also have a meaning in the rest of the app.
    e.preventDefault();
    e.stopPropagation();
  };

  const openUserMenu = (at: { clientX: number; clientY: number }, item: BrowserItem) => {
    const id = item.userId!;
    openMenu({ clientX: at.clientX, clientY: at.clientY }, [
      { label: "Rename", shortcut: "F2", onSelect: () => setRenamingId(id) },
      {
        label: "Delete…",
        // Not part of the song, so there is no undo.
        onSelect: () =>
          openMenu({ clientX: at.clientX, clientY: at.clientY }, [
            { kind: "heading", label: `Delete ${item.name}?` },
            { label: "Delete", onSelect: () => void (isPatch(item) ? patches.remove(id) : controller.deletePreset(id)) },
            { label: "Keep", onSelect: () => undefined },
          ]),
      },
    ]);
  };

  return (
    <aside className="daw-presets" data-testid="preset-browser" aria-label="Presets">
      <div className="daw-presets__search">
        <input
          className="daw-input"
          type="search"
          placeholder="Search presets"
          aria-label="Search presets"
          spellCheck={false}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setActiveKey(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              if (query) setQuery("");
              else treeRef.current?.focus();
            } else if (e.key === "ArrowDown" || e.key === "Enter") {
              const first = rows.find((r) => r.kind !== "folder") ?? rows[0];
              if (first && activeIdx < 0) setActiveKey(first.key);
              treeRef.current?.focus();
            } else {
              return;
            }
            e.preventDefault();
          }}
        />
      </div>
      <div className="daw-presets__bar">
        <SegmentedControl
          label="Browse"
          size="sm"
          segments={VIEWS}
          value={view}
          onChange={(next) => {
            setView(next);
            setActiveKey(null);
          }}
        />
        <IconButton
          size="sm"
          label="Preview sounds"
          tip={snapshot.auditionMuted ? "Sounds are not played when picked" : "Plays a sound when you pick it"}
          on={!snapshot.auditionMuted}
          onClick={() => auditioner.toggleMuted()}
        >
          <TransportIcon name="speaker" />
        </IconButton>
      </div>
      <div
        ref={treeRef}
        className="daw-presets__tree"
        role="tree"
        aria-label="Presets"
        tabIndex={0}
        aria-activedescendant={active ? rowId(active.key) : undefined}
        onKeyDown={onTreeKeyDown}
        onKeyUp={loadPassed}
        onBlur={loadPassed}
      >
        {rows.map((row) => {
          const isActive = row === active;
          const common = {
            id: rowId(row.key),
            role: "treeitem",
            "aria-level": row.depth + 1,
            "aria-selected": isActive,
            style: { "--depth": row.depth } as React.CSSProperties,
          };
          if (row.kind === "folder") {
            const folderPlugin = plugins.get(row.key);
            const canDragFolder = isEditor && Boolean(folderPlugin);
            return (
              <React.Fragment key={row.key}>
                <div
                  {...common}
                  className={`daw-presets__row daw-presets__row--folder ${isActive ? "daw-presets__row--active" : ""}`}
                  aria-expanded={row.open}
                  draggable={canDragFolder}
                  onDragStart={
                    canDragFolder && folderPlugin
                      ? (e) => {
                          if (e.dataTransfer) e.dataTransfer.effectAllowed = "copy";
                          startDrag(
                            {
                              kind: "browser_item",
                              pluginUri: folderPlugin.uri,
                              category: folderPlugin.category,
                            },
                            e.dataTransfer,
                          );
                        }
                      : undefined
                  }
                  onDragEnd={canDragFolder ? () => endDrag() : undefined}
                  onClick={() => {
                    setActiveKey(row.key);
                    if (!query) setOpen(row.key, !row.open);
                  }}
                >
                  <span className={`daw-presets__chevron ${row.open ? "" : "daw-presets__chevron--closed"}`}>
                    <Icon name="chevron" />
                  </span>
                  <span className="daw-presets__name daw-ellipsis">{row.label}</span>
                  <span className="daw-presets__count daw-mono">{row.count}</span>
                </div>
                {row.key === USER_FOLDER_KEY && row.open && row.count === 0 && (
                  <div className="daw-presets__empty">
                    Save one with <Icon name="save" /> on a plugin
                  </div>
                )}
              </React.Fragment>
            );
          }
          const { item } = row;
          const isLoaded = isGroove(item)
            ? usedGroove?.name === item.name
            : isPatch(item)
            ? forPatch.kind === "track" && isPatchLoaded(song, forPatch.trackId, item.devices, [...plugins.values()])
            : isPresetOn(item);
          if (item.userId && renamingId === item.userId) {
            return (
              <div key={row.key} {...common} className="daw-presets__row">
                <RenameInput
                  value={item.name}
                  ariaLabel={`Rename ${item.name}`}
                  className="daw-presets__rename"
                  onCommit={(name) => {
                    if (name.trim() === item.name) return;
                    if (isPatch(item)) void patches.rename(item.userId!, name);
                    else void controller.renamePreset(item.userId!, name);
                  }}
                  onClose={() => {
                    setRenamingId(null);
                    treeRef.current?.focus({ preventScroll: true });
                  }}
                />
              </div>
            );
          }
          return (
            <div
              key={row.key}
              {...common}
              className={`daw-presets__row ${isActive ? "daw-presets__row--active" : ""} ${isLoaded ? "daw-presets__row--loaded" : ""}`}
              aria-current={isLoaded || undefined}
              // A viewer can still hear an instrument.
              aria-disabled={!isEditor && !isPatch(item) && (isGroove(item) || plugins.get(item.pluginUri)!.category !== "instrument")}
              draggable={isEditor}
              onDragStart={
                isEditor
                  ? (e) => {
                      const targetEl =
                        e.target instanceof Element ? e.target : (e.target as Node | null)?.parentElement ?? null;
                      if (targetEl?.closest("button, input")) {
                        e.preventDefault();
                        return;
                      }
                      if (e.dataTransfer) e.dataTransfer.effectAllowed = "copy";
                      startDrag(
                        isGroove(item)
                          ? { kind: "groove", name: item.name, grooveId: null }
                          : isPatch(item)
                          ? { kind: "patch", name: item.name, devices: item.devices }
                          : {
                              kind: "browser_item",
                              pluginUri: item.pluginUri,
                              category: plugins.get(item.pluginUri)!.category,
                              presetParams: item.params,
                              presetName: item.name,
                            },
                        e.dataTransfer,
                      );
                    }
                  : undefined
              }
              onDragEnd={isEditor ? () => endDrag() : undefined}
              onClick={() => {
                setActiveKey(row.key);
                load(item);
              }}
              onContextMenu={(e) => {
                if (!item.userId) return;
                e.preventDefault();
                setActiveKey(row.key);
                openUserMenu(e, item);
              }}
            >
              <span className="daw-presets__name daw-ellipsis" data-tip={item.name.length > 24 ? item.name : undefined}>
                {item.name}
              </span>
              {isPatch(item) && !item.userId && <span className="daw-presets__kind">Patch</span>}
              {item.userId && (
                <button
                  type="button"
                  className="daw-presets__more"
                  tabIndex={-1}
                  aria-label={`${item.name} menu`}
                  onClick={(e) => {
                    e.stopPropagation();
                    openUserMenu(e, item);
                  }}
                >
                  ⋯
                </button>
              )}
            </div>
          );
        })}
        {rows.length === 0 && <div className="daw-presets__empty">No presets found</div>}
      </div>
      {hasGrooves && (
        <GroovePool
          controller={controller}
          snapshot={snapshot}
          target={grooveTarget}
          state={groovePool}
          setState={setGroovePool}
        />
      )}
      <Target
        snapshot={snapshot}
        grooveTarget={active?.kind === "groove" ? grooveTarget : undefined}
        patchTarget={active?.kind === "patch" ? forPatch : undefined}
        target={active?.kind === "preset" ? targets.get(active.item.pluginUri) : undefined}
        plugin={active?.kind === "preset" ? plugins.get(active.item.pluginUri) : undefined}
      />
    </aside>
  );
};

/** Says where the marked sound goes, before it does. */
const Target: React.FC<{
  snapshot: DawUiSnapshot;
  grooveTarget: GrooveTarget | undefined;
  patchTarget: ReturnType<typeof patchTarget> | undefined;
  target: ReturnType<typeof presetTarget> | undefined;
  plugin: PluginDescriptorDto | undefined;
}> = ({ snapshot: { role, song }, grooveTarget, patchTarget: forPatch, target, plugin }) => {
  let text = "";
  if (role !== "editor") text = "View only";
  else if (grooveTarget) {
    text = grooveTarget.kind === "song" ? "Whole song" : (targetTrack(song, grooveTarget)?.name ?? "Select an instrument track");
  } else if (forPatch) {
    text = forPatch.kind === "track" ? `Replaces all on ${song.tracks[forPatch.trackId].name}` : "Makes a new track";
  } else if (target && plugin) {
    if (target.kind === "plugin") text = `${song.tracks[target.trackId].name} · ${plugin.name}`;
    else if (target.kind === "add") text = `Adds ${plugin.name} to ${song.tracks[target.trackId].name}`;
    else if (target.kind === "new_track") text = "Makes a new track";
    else text = "Select a track first";
  }
  return (
    <div className="daw-presets__target daw-ellipsis" data-testid="preset-target">
      {text}
    </div>
  );
};
