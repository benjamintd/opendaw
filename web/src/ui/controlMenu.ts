import type React from "react";
import type { PreviewTarget } from "../contracts";
import type { DawController } from "../state/dawStore";
import { keepsNativeMenu, useContextMenu } from "./ContextMenu";
import { controlMenuItems } from "./menus";

/** `onContextMenu` of a control that moves `target`. */
export function useControlMenu(
  controller: DawController,
  target: PreviewTarget,
  /** Opens a field to type a value, for a control that shows none to click on. */
  onSetValue?: () => void,
): (e: React.MouseEvent) => void {
  const openMenu = useContextMenu();
  return (e) => {
    if (keepsNativeMenu(e.target)) return;
    const items = controlMenuItems(controller, target, onSetValue);
    // The menu of what the control is on, such as the plugin, is still of use.
    if (items.length === 0) return;
    e.preventDefault();
    e.stopPropagation();
    openMenu(e, items);
  };
}
