/** Right-click menus. One provider holds the open menu; anything below it can open another. */

import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Icon } from "./controls";
import { rgb24ToHex } from "./tokens";

export type MenuItem =
  | { kind: "separator" }
  | { kind: "heading"; label: string }
  | { kind: "colors"; colors: readonly number[]; current: number; onPick(color: number): void }
  | {
      kind?: "action";
      label: string;
      shortcut?: string;
      /** Set on items that show a state; gives them a tick. */
      checked?: boolean;
      disabled?: boolean;
      onSelect(): void;
    };

interface Point {
  clientX: number;
  clientY: number;
}

/** With the button that opens it as `anchor`, a second press of that button closes it. */
type OpenMenu = (at: Point, items: readonly MenuItem[], anchor?: Element) => void;

const EDGE_GAP_PX = 4;
const MenuContext = createContext<OpenMenu>(() => undefined);

export const useContextMenu = (): OpenMenu => useContext(MenuContext);

export const ContextMenuProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [menu, setMenu] = useState<{ at: Point; items: readonly MenuItem[]; anchor?: Element; key: number } | null>(null);
  const open = useCallback<OpenMenu>((at, items, anchor) => {
    setMenu((last) =>
      anchor && last?.anchor === anchor
        ? null
        : { at: { clientX: at.clientX, clientY: at.clientY }, items, anchor, key: (last?.key ?? 0) + 1 },
    );
  }, []);
  const close = useCallback(() => setMenu(null), []);
  return (
    <MenuContext.Provider value={open}>
      {children}
      {menu && menu.items.length > 0 && <Menu key={menu.key} at={menu.at} items={menu.items} anchor={menu.anchor} onClose={close} />}
    </MenuContext.Provider>
  );
};

const Menu: React.FC<{ at: Point; items: readonly MenuItem[]; anchor?: Element; onClose(): void }> = ({
  at,
  items,
  anchor,
  onClose,
}) => {
  const ref = useRef<HTMLDivElement | null>(null);
  const returnFocusTo = useMemo(() => document.activeElement, []);

  useLayoutEffect(() => {
    const el = ref.current!;
    const { width, height } = el.getBoundingClientRect();
    el.style.left = `${Math.max(EDGE_GAP_PX, Math.min(at.clientX, window.innerWidth - width - EDGE_GAP_PX))}px`;
    el.style.top = `${Math.max(EDGE_GAP_PX, Math.min(at.clientY, window.innerHeight - height - EDGE_GAP_PX))}px`;
    el.focus({ preventScroll: true });
  }, [at]);

  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      if (e.target instanceof Node && !ref.current?.contains(e.target) && !anchor?.contains(e.target)) onClose();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("wheel", onClose, { capture: true, passive: true });
    window.addEventListener("resize", onClose);
    window.addEventListener("blur", onClose);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("wheel", onClose, true);
      window.removeEventListener("resize", onClose);
      window.removeEventListener("blur", onClose);
    };
  }, [anchor, onClose]);

  const closeAndReturnFocus = () => {
    onClose();
    if (returnFocusTo instanceof HTMLElement && returnFocusTo !== document.body) returnFocusTo.focus();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    // The global shortcuts must not see keys that are meant for the menu.
    e.stopPropagation();
    if (e.key === "Escape" || e.key === "Tab") {
      e.preventDefault();
      closeAndReturnFocus();
      return;
    }
    const buttons = [...ref.current!.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next = {
      ArrowDown: at + 1,
      ArrowRight: at + 1,
      ArrowUp: at < 0 ? buttons.length - 1 : at - 1,
      ArrowLeft: at < 0 ? buttons.length - 1 : at - 1,
      Home: 0,
      End: buttons.length - 1,
    }[e.key];
    if (next === undefined || buttons.length === 0) return;
    e.preventDefault();
    buttons[(next + buttons.length) % buttons.length].focus();
  };

  // Close first: the action may open an inline editor that takes the focus.
  const run = (action: () => void) => () => {
    onClose();
    action();
  };

  return (
    <div
      ref={ref}
      className="daw-menu"
      role="menu"
      tabIndex={-1}
      data-testid="context-menu"
      onKeyDown={onKeyDown}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      {items.map((item, i) => {
        switch (item.kind) {
          case "separator":
            return <div key={i} className="daw-menu__separator" role="separator" />;
          case "heading":
            return (
              <div key={i} className="daw-menu__heading daw-ellipsis" role="presentation">
                {item.label}
              </div>
            );
          case "colors":
            return (
              <div key={i} className="daw-menu__colors" role="group" aria-label="Color">
                {item.colors.map((color) => (
                  <button
                    key={color}
                    type="button"
                    role="menuitemradio"
                    aria-checked={color === item.current}
                    aria-label={`Color ${rgb24ToHex(color)}`}
                    className="daw-menu__color"
                    style={{ backgroundColor: rgb24ToHex(color) }}
                    onClick={run(() => item.onPick(color))}
                  />
                ))}
              </div>
            );
          default:
            return (
              <button
                key={i}
                type="button"
                className="daw-menu__item"
                role={item.checked === undefined ? "menuitem" : "menuitemcheckbox"}
                aria-checked={item.checked}
                disabled={item.disabled}
                onClick={run(item.onSelect)}
              >
                <span className="daw-menu__tick">{item.checked && <Icon name="check" />}</span>
                <span className="daw-menu__label daw-ellipsis">{item.label}</span>
                {item.shortcut && <span className="daw-menu__shortcut">{item.shortcut}</span>}
              </button>
            );
        }
      })}
    </div>
  );
};

/** Where the browser's own menu is still the useful one: text to edit or copy. */
export function keepsNativeMenu(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return target.closest('input:not([type="range"]), textarea, [contenteditable="true"], .daw-secret-box') !== null;
}
