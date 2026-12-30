import React from "react";
import { useContextMenu, type MenuItem } from "../ContextMenu";
import { EDGE_GAP_PX } from "../controls";
import { Button, type ButtonProps } from "./Button";

export interface MenuButtonProps extends Omit<ButtonProps, "onClick" | "on"> {
  /** Read on the press, as they may depend on what is selected. */
  items(): readonly MenuItem[];
}

/** A button that opens a menu of actions below it: the same menu as a right click. */
export const MenuButton: React.FC<MenuButtonProps> = ({ items, ...button }) => {
  const openMenu = useContextMenu();
  return (
    <Button
      {...button}
      aria-haspopup="menu"
      onClick={(e) => {
        e.stopPropagation();
        const { left, bottom } = e.currentTarget.getBoundingClientRect();
        openMenu({ clientX: left, clientY: bottom + EDGE_GAP_PX }, items(), e.currentTarget);
      }}
    />
  );
};
