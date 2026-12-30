/**
 * A dropdown with its own list. The button keeps the focus and `aria-activedescendant` marks the
 * option that the keys are on (the select-only combobox of the ARIA practices guide).
 */

import React, { useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Icon } from "../controls";
import { DRAG_GUARD } from "../useDragValue";
import type { ControlSize } from "./Button";
import { useFloating } from "./useFloating";

const TYPE_AHEAD_MS = 500;
const PAGE_OPTIONS = 10;

export interface SelectOption<T extends string | number> {
  value: T;
  label: string;
  disabled?: boolean;
  /** Small text at the right. */
  hint?: string;
}

export interface SelectGroup<T extends string | number> {
  label: string;
  options: readonly SelectOption<T>[];
}

export interface SelectProps<T extends string | number> {
  /** The accessible name. */
  label: string;
  /** Options, groups of options, or both. */
  options: readonly (SelectOption<T> | SelectGroup<T>)[];
  /** Null when there is no current choice, for a list that adds or applies something. */
  value: T | null;
  /** Not called for the current choice, unless `canRepeat`. */
  onChange(value: T): void;
  /** Choosing the current option again does something, such as loading it afresh. */
  canRepeat?: boolean;
  /** Shown while `value` is none of the options. */
  placeholder?: string;
  /** Before the value. */
  icon?: React.ReactNode;
  /** Puts something else than the label of the current option on the button, such as "Snap: 1/16". */
  display?: React.ReactNode;
  size?: ControlSize;
  /** No fill at rest. */
  quiet?: boolean;
  /** Leaves out the arrow, where there is no room for it. */
  arrow?: boolean;
  disabled?: boolean;
  tip?: string;
  className?: string;
  testId?: string;
  onContextMenu?: React.MouseEventHandler;
}

const isGroup = <T extends string | number>(entry: SelectOption<T> | SelectGroup<T>): entry is SelectGroup<T> =>
  "options" in entry;

export function Select<T extends string | number>({
  label,
  options,
  value,
  onChange,
  canRepeat = false,
  placeholder = "",
  icon,
  display,
  size = "md",
  quiet = false,
  arrow = true,
  disabled = false,
  tip,
  className = "",
  testId,
  onContextMenu,
}: SelectProps<T>): React.ReactElement {
  const flat = useMemo(() => options.flatMap((entry) => (isGroup(entry) ? entry.options : [entry])), [options]);
  const current = flat.findIndex((option) => option.value === value);
  /** The option the keys are on, or -1 for none; null while closed. */
  const [active, setActive] = useState<number | null>(null);
  const open = active !== null && !disabled;
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const openedByPointer = useRef(false);
  const typed = useRef({ text: "", atMs: 0 });
  const id = useId();
  const optionId = (index: number) => `${id}-${index}`;
  // Room for the longest label, so that a new choice does not move what is beside it.
  const widest = useMemo(
    () => [placeholder, ...flat.map((o) => o.label)].reduce((a, b) => (b.length > a.length ? b : a)),
    [flat, placeholder],
  );

  const close = useCallback(() => setActive(null), []);
  /** After a click the next thing is often Space to play, which would open the list again. */
  const closeAfterPointer = useCallback(() => {
    setActive(null);
    if (openedByPointer.current) buttonRef.current?.blur();
  }, []);

  const choose = (index: number) => {
    const option = flat[index];
    if (!option || option.disabled) return;
    closeAfterPointer();
    if (index !== current || canRepeat) onChange(option.value);
  };

  /** The nearest option from `index` on that can be chosen; the other way when there is none. */
  const enabledFrom = (index: number, direction: 1 | -1): number => {
    const start = Math.max(0, Math.min(flat.length - 1, index));
    for (const step of [direction, -direction]) {
      for (let i = start; i >= 0 && i < flat.length; i += step) {
        if (!flat[i].disabled) return i;
      }
    }
    return -1;
  };

  const openList = (byPointer: boolean) => {
    openedByPointer.current = byPointer;
    typed.current.text = "";
    setActive(current >= 0 ? current : byPointer ? -1 : enabledFrom(0, 1));
    // A click does not focus a button in every browser, and the keys go through it.
    buttonRef.current?.focus({ preventScroll: true });
  };

  const typeAhead = (key: string, nowMs: number, from: number) => {
    const { text, atMs } = typed.current;
    const next = (nowMs - atMs < TYPE_AHEAD_MS ? text : "") + key.toLowerCase();
    typed.current = { text: next, atMs: nowMs };
    // One letter again and again goes through all that start with it.
    const repeated = [...next].every((c) => c === next[0]);
    const query = repeated ? next[0] : next;
    const start = repeated ? from + 1 : Math.max(0, from);
    for (let i = 0; i < flat.length; i += 1) {
      const index = (start + i) % flat.length;
      if (!flat[index].disabled && flat[index].label.toLowerCase().startsWith(query)) return setActive(index);
    }
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (!open) {
      if (!["Enter", " ", "ArrowDown", "ArrowUp"].includes(e.key)) return;
      e.preventDefault();
      e.stopPropagation();
      openList(false);
      return;
    }
    if (e.key === "Tab") return close();
    // The app's shortcuts must not see keys that are meant for the list.
    e.stopPropagation();
    const isTyping = e.timeStamp - typed.current.atMs < TYPE_AHEAD_MS && typed.current.text !== "";
    const move = {
      ArrowDown: () => enabledFrom(active + 1, 1),
      ArrowUp: () => enabledFrom(active < 0 ? flat.length - 1 : active - 1, -1),
      PageDown: () => enabledFrom(active + PAGE_OPTIONS, 1),
      PageUp: () => enabledFrom(active - PAGE_OPTIONS, -1),
      Home: () => enabledFrom(0, 1),
      End: () => enabledFrom(flat.length - 1, -1),
    }[e.key];
    if (move) setActive(move());
    else if (e.key === "Escape") close();
    else if (e.key === "Enter" || (e.key === " " && !isTyping)) choose(active);
    else if (e.key.length === 1) typeAhead(e.key, e.timeStamp, active);
    else return;
    e.preventDefault();
  };

  let index = -1;
  const renderOption = (option: SelectOption<T>) => {
    index += 1;
    const at = index;
    return (
      <div
        key={option.value}
        id={optionId(at)}
        role="option"
        aria-selected={at === current}
        aria-disabled={option.disabled || undefined}
        aria-label={option.hint && option.label}
        aria-description={option.hint}
        data-active={at === active || undefined}
        className="ctl-option"
        onPointerMove={() => at !== active && !option.disabled && setActive(at)}
        onClick={() => choose(at)}
      >
        <span className="ctl-option__check">{at === current && <Icon name="check" />}</span>
        <span className="ctl-option__label daw-ellipsis">{option.label}</span>
        {option.hint && <span className="ctl-option__hint">{option.hint}</span>}
      </div>
    );
  };

  return (
    <div className={`ctl-select ${className}`} {...DRAG_GUARD} onContextMenu={onContextMenu}>
      <button
        ref={buttonRef}
        type="button"
        role="combobox"
        className={`ctl ctl-btn ctl-select__button ctl--${size} ${quiet ? "ctl--quiet" : ""}`}
        aria-label={label}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-activedescendant={open && active >= 0 ? optionId(active) : undefined}
        data-value={value ?? ""}
        data-tip={tip}
        data-testid={testId}
        disabled={disabled}
        // The app takes the focus from a clicked button, and that would close the list before the click does.
        onMouseDown={(e) => {
          e.preventDefault();
          e.stopPropagation();
        }}
        onClick={(e) => {
          e.stopPropagation();
          if (open) closeAfterPointer();
          else openList(e.detail > 0);
        }}
        onKeyDown={onKeyDown}
        onKeyUp={(e) => {
          if (e.key === " ") e.preventDefault(); // Firefox clicks here, even after a prevented press.
        }}
        onBlur={close}
      >
        {icon}
        <span className="ctl-select__value" data-widest={display === undefined ? widest : undefined}>
          <span className="daw-ellipsis">{display ?? flat[current]?.label ?? placeholder}</span>
        </span>
        {arrow && <Icon name="chevron" />}
      </button>
      {open && (
        <SelectList anchorRef={buttonRef} id={id} label={label} activeId={optionId(active)} onClose={closeAfterPointer}>
          {options.map((entry) =>
            isGroup(entry) ? (
              <div key={`group ${entry.label}`} role="group" aria-label={entry.label}>
                <div className="ctl-option__group daw-ellipsis" aria-hidden="true">
                  {entry.label}
                </div>
                {entry.options.map(renderOption)}
              </div>
            ) : (
              renderOption(entry)
            ),
          )}
        </SelectList>
      )}
    </div>
  );
}

const SelectList: React.FC<{
  anchorRef: React.RefObject<HTMLElement | null>;
  id: string;
  label: string;
  activeId: string;
  onClose(): void;
  children: React.ReactNode;
}> = ({ anchorRef, id, label, activeId, onClose, children }) => {
  const ref = useFloating({ anchorRef, onClose, list: true });

  useLayoutEffect(() => {
    document.getElementById(activeId)?.scrollIntoView?.({ block: "nearest" });
  }, [activeId]);

  return (
    <div
      ref={ref}
      id={id}
      role="listbox"
      aria-label={label}
      className="ctl-surface ctl-listbox"
      // Keeps the focus on the button.
      onMouseDown={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
      // A `<label>` around the select would pass the click on to the button and open it again.
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      {children}
    </div>
  );
};
