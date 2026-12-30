/** The one layout of the right panel (ADR 0008 §2.3.F): titled sections of rows, with the label left and the control right. */

import React from "react";
import "./rightPanel.css";

export const PanelSection: React.FC<{ title?: string; children: React.ReactNode }> = ({ title, children }) => (
  <section className="daw-panel-section" aria-label={title}>
    {title && <h3 className="daw-panel-section__title">{title}</h3>}
    {children}
  </section>
);

export interface PanelRowProps {
  label: string;
  tip?: string;
  /** Small text under the control. */
  note?: React.ReactNode;
  noteTestId?: string;
  children: React.ReactNode;
}

export const PanelRow: React.FC<PanelRowProps> = ({ label, tip, note, noteTestId, children }) => (
  <div className="daw-setting">
    <span className="daw-setting__label" data-tip={tip}>
      {label}
    </span>
    <div className="daw-setting__control">{children}</div>
    {note !== undefined && (
      <span className="daw-setting__note" data-testid={noteTestId}>
        {note}
      </span>
    )}
  </div>
);

export interface PanelCheckboxProps {
  label: string;
  checked: boolean;
  disabled?: boolean;
  onChange(checked: boolean): void;
}

export const PanelCheckbox: React.FC<PanelCheckboxProps> = ({ label, checked, disabled, onChange }) => (
  <label className="daw-setting daw-setting--check">
    <span className="daw-setting__label">{label}</span>
    <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
  </label>
);
