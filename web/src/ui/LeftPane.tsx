/** The preset browser (PRD 0016 §2.2): a searchable tree. Clicking or stepping loads a preset. */

import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { PluginDescriptorDto } from "../contracts";
import type { DawController, DawUiSnapshot } from "../state/dawStore";
import {
  USER_FOLDER_KEY,
  buildPresetTree,
  isPresetLoaded,
  presetRows,
  presetTarget,
  type PresetItem,
  type PresetRow,
} from "../state/presets";
import { endDrag, startDrag } from "../state/dragSession";
import { SYNTH_URI } from "../state/notes";
import { useContextMenu } from "./ContextMenu";
import { Icon } from "./controls";
import { RenameInput } from "./InlineRename";
import "./leftPane.css";

interface LeftPaneProps {
  controller: DawController;
  snapshot: DawUiSnapshot;
}

const rowId = (key: string) => `preset-row-${key}`;

export const LeftPane: React.FC<LeftPaneProps> = (props) => {
  // Kept here, so that closing the pane does not fold everything again.
  const [openKeys, setOpenKeys] = useState<ReadonlySet<string>>(() => new Set([SYNTH_URI]));
  const [query, setQuery] = useState("");
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const { browserOpen } = props.snapshot;
  const wasOpen = useRef(browserOpen);
  // Only when the user opens it, not when the page loads with it open.
  const takeFocus = browserOpen && !wasOpen.current;
  useEffect(() => {
    wasOpen.current = browserOpen;
  }, [browserOpen]);
  if (!browserOpen) return null;
  return <Browser {...props} {...{ openKeys, setOpenKeys, query, setQuery, activeKey, setActiveKey, takeFocus }} />;
};

interface BrowserProps extends LeftPaneProps {
  openKeys: ReadonlySet<string>;
  setOpenKeys(keys: ReadonlySet<string>): void;
  query: string;
  setQuery(query: string): void;
  activeKey: string | null;
  setActiveKey(key: string | null): void;
  takeFocus: boolean;
}

const Browser: React.FC<BrowserProps> = ({
  controller,
  snapshot,
  openKeys,
  setOpenKeys,
  query,
  setQuery,
  activeKey,
  setActiveKey,
  takeFocus,
}) => {
  const { presetStore } = controller;
  const { song, selectedTrackId, focusedPluginId } = snapshot;
  const isEditor = snapshot.role === "editor";
  const openMenu = useContextMenu();
  const treeRef = useRef<HTMLDivElement | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  /** Reached by holding an arrow key; loaded when it is released. */
  const passing = useRef<PresetItem | null>(null);

  const userPresets = useSyncExternalStore(
    (cb) => presetStore.subscribe(cb),
    () => presetStore.getAll(),
  );
  const plugins = useMemo(() => new Map(controller.crdt.getBuiltinPlugins().map((d) => [d.uri, d])), [controller]);
  const tree = useMemo(() => buildPresetTree([...plugins.values()], userPresets), [plugins, userPresets]);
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

  const load = (item: PresetItem) => {
    passing.current = null;
    if (isEditor) void controller.loadPreset(item);
  };
  const setOpen = (key: string, open: boolean) => {
    const next = new Set(openKeys);
    if (open) next.add(key);
    else next.delete(key);
    setOpenKeys(next);
  };

  /** Stepping swaps the sound of a plugin in focus, but never adds one: that takes Enter or a click. */
  const step = (to: number, held: boolean) => {
    const row = rows[Math.max(0, Math.min(rows.length - 1, to))];
    if (!row) return;
    setActiveKey(row.key);
    passing.current = null;
    if (row.kind !== "preset" || row.key === activeKey || targets.get(row.item.pluginUri)?.kind !== "plugin") return;
    if (held) passing.current = row.item;
    else load(row.item);
  };
  const loadPassed = () => {
    if (passing.current) load(passing.current);
  };

  const onTreeKeyDown = (e: React.KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    const move = { ArrowDown: activeIdx + 1, ArrowUp: activeIdx - 1, Home: 0, End: rows.length - 1 }[e.key];
    if (move !== undefined) {
      step(move, e.repeat);
    } else if (e.key === "Enter") {
      if (active?.kind === "preset") load(active.item);
      else if (active) setOpen(active.key, !active.open);
    } else if (e.key === "ArrowRight") {
      if (active?.kind === "folder") {
        if (active.open) step(activeIdx + 1, false);
        else setOpen(active.key, true);
      }
    } else if (e.key === "ArrowLeft") {
      if (active?.kind === "folder" && active.open && !query) setOpen(active.key, false);
      else if (active?.parent) setActiveKey(active.parent);
    } else if (e.key === "F2") {
      if (active?.kind === "preset" && active.item.userId) setRenamingId(active.item.userId);
    } else {
      return;
    }
    // Enter and the arrows also have a meaning in the rest of the app.
    e.preventDefault();
    e.stopPropagation();
  };

  const openUserMenu = (at: { clientX: number; clientY: number }, item: PresetItem) => {
    const id = item.userId!;
    openMenu({ clientX: at.clientX, clientY: at.clientY }, [
      { label: "Rename", shortcut: "F2", onSelect: () => setRenamingId(id) },
      {
        label: "Delete…",
        // Not part of the song, so there is no undo.
        onSelect: () =>
          openMenu({ clientX: at.clientX, clientY: at.clientY }, [
            { kind: "heading", label: `Delete ${item.name}?` },
            { label: "Delete", onSelect: () => void controller.deletePreset(id) },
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
              const first = rows.find((r) => r.kind === "preset") ?? rows[0];
              if (first && activeIdx < 0) setActiveKey(first.key);
              treeRef.current?.focus();
            } else {
              return;
            }
            e.preventDefault();
          }}
        />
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
          const target = targets.get(item.pluginUri);
          const plugin = plugins.get(item.pluginUri)!;
          const isLoaded = target?.kind === "plugin" && isPresetLoaded(song, target.pluginId, plugin, item.params);
          if (item.userId && renamingId === item.userId) {
            return (
              <div key={row.key} {...common} className="daw-presets__row">
                <RenameInput
                  value={item.name}
                  ariaLabel={`Rename ${item.name}`}
                  className="daw-presets__rename"
                  onCommit={(name) => {
                    if (name.trim() !== item.name) void controller.renamePreset(item.userId!, name);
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
              aria-disabled={!isEditor}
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
                        {
                          kind: "browser_item",
                          pluginUri: item.pluginUri,
                          category: plugin.category,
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
      <Target
        snapshot={snapshot}
        target={active?.kind === "preset" ? targets.get(active.item.pluginUri) : undefined}
        plugin={active?.kind === "preset" ? plugins.get(active.item.pluginUri) : undefined}
      />
    </aside>
  );
};

/** Says where the marked preset goes, before it does. */
const Target: React.FC<{
  snapshot: DawUiSnapshot;
  target: ReturnType<typeof presetTarget> | undefined;
  plugin: PluginDescriptorDto | undefined;
}> = ({ snapshot: { role, song }, target, plugin }) => {
  let text = "";
  if (role !== "editor") text = "View only";
  else if (target && plugin) {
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
