import React, { useEffect, useRef } from "react";

export interface RenameInputProps {
  value: string;
  ariaLabel: string;
  className?: string;
  style?: React.CSSProperties;
  onCommit(value: string): void;
  onClose(): void;
}

/** A name being edited. Enter or leaving the field keeps the text; Escape drops it. */
export const RenameInput: React.FC<RenameInputProps> = ({ value, ariaLabel, className = "", style, onCommit, onClose }) => {
  const ref = useRef<HTMLInputElement | null>(null);
  const done = useRef(false);

  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);

  const finish = (keep: boolean) => {
    if (done.current) return;
    done.current = true;
    if (keep) onCommit(ref.current!.value);
    onClose();
  };

  return (
    <input
      ref={ref}
      className={`daw-rename-input ${className}`}
      style={style}
      aria-label={ariaLabel}
      defaultValue={value}
      maxLength={64}
      spellCheck={false}
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onBlur={() => finish(true)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Enter") finish(true);
        if (e.key === "Escape") finish(false);
      }}
    />
  );
};

export interface RenamableProps {
  name: string;
  /** What is renamed, for assistive tech, e.g. `Rename Drums`. */
  ariaLabel: string;
  className: string;
  editing: boolean;
  disabled: boolean;
  onEditingChange(editing: boolean): void;
  onCommit(value: string): void;
}

/** A name that turns into a text field when clicked. */
export const Renamable: React.FC<RenamableProps> = ({
  name,
  ariaLabel,
  className,
  editing,
  disabled,
  onEditingChange,
  onCommit,
}) => {
  if (editing && !disabled) {
    return (
      <RenameInput
        value={name}
        ariaLabel={ariaLabel}
        className={className}
        onCommit={onCommit}
        onClose={() => onEditingChange(false)}
      />
    );
  }
  return (
    <span
      className={`${className} daw-ellipsis ${disabled ? "" : "daw-renamable"}`}
      data-tip={name}
      onClick={() => !disabled && onEditingChange(true)}
    >
      {name}
    </span>
  );
};
