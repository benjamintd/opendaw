import "@testing-library/jest-dom/vitest";
import { cleanup, createEvent, fireEvent, render, screen, within } from "@testing-library/react";
import React, { Profiler, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PreviewTarget } from "../../contracts";
import type { DawController } from "../../state/dawStore";
import { ContextMenuProvider } from "../ContextMenu";
import { Button, IconButton } from "./Button";
import { MenuButton } from "./MenuButton";
import { PanKnob } from "./PanKnob";
import { SegmentedControl } from "./SegmentedControl";
import { Select, type SelectProps } from "./Select";
import { Slider } from "./Slider";
import { SplitButton } from "./SplitButton";

afterEach(cleanup);

const GRID: SelectProps<string>["options"] = [
  { value: "off", label: "Off" },
  { label: "Straight", options: [{ value: "4", label: "1/4" }, { value: "8", label: "1/8" }, { value: "bar", label: "Bar" }] },
  { label: "Swung", options: [{ value: "beat", label: "Beat", disabled: true }, { value: "big", label: "Big" }] },
];

const Grid: React.FC<Partial<SelectProps<string>> & { onPick?: (v: string) => void }> = ({ onPick, ...props }) => {
  const [value, setValue] = useState<string | null>("4");
  return (
    <Select
      label="Grid"
      options={GRID}
      value={value}
      onChange={(v) => {
        setValue(v);
        onPick?.(v);
      }}
      {...props}
    />
  );
};

const box = () => screen.getByRole("combobox", { name: "Grid" });
const list = () => screen.queryByRole("listbox", { name: "Grid" });
const activeText = () => document.getElementById(box().getAttribute("aria-activedescendant") ?? "")?.textContent;
const press = (...keys: string[]) => keys.forEach((key) => fireEvent.keyDown(box(), { key }));

describe("Select", () => {
  it("opens on the current choice, and picks another with the pointer", () => {
    const onPick = vi.fn();
    render(<Grid onPick={onPick} />);
    expect(box()).toHaveTextContent("1/4");
    expect(box()).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(box());
    expect(box()).toHaveAttribute("aria-expanded", "true");
    expect(box()).toHaveAttribute("aria-controls", list()!.id);
    expect(screen.getByRole("option", { selected: true })).toHaveTextContent("1/4");
    expect(within(screen.getByRole("group", { name: "Swung" })).getAllByRole("option")).toHaveLength(2);
    fireEvent.click(screen.getByRole("option", { name: "Beat" }));
    expect(list()).toBeInTheDocument();
    fireEvent.click(screen.getByRole("option", { name: "1/8" }));
    expect(list()).toBeNull();
    expect(box()).toHaveTextContent("1/8");
    expect(onPick.mock.calls).toEqual([["8"]]);
  });

  it("moves with the keys, past what is disabled, and keeps the focus on the button", () => {
    const onPick = vi.fn();
    const outer = vi.fn();
    window.addEventListener("keydown", outer);
    render(<Grid onPick={onPick} />);
    box().focus();
    press("ArrowDown");
    expect(activeText()).toBe("1/4");
    press("End");
    expect(activeText()).toBe("Big");
    press("ArrowUp");
    expect(activeText()).toBe("Bar");
    press("Home", "ArrowUp");
    expect(activeText()).toBe("Off");
    press("Escape");
    expect(list()).toBeNull();
    expect(onPick).not.toHaveBeenCalled();
    press(" ", "End", "Enter");
    expect(onPick.mock.calls).toEqual([["big"]]);
    expect(box()).toHaveFocus();
    expect(outer).not.toHaveBeenCalled();
    window.removeEventListener("keydown", outer);
  });

  it("finds options by their first letters", () => {
    render(<Grid />);
    const type = (key: string, atMs: number) => {
      const event = createEvent.keyDown(box(), { key });
      Object.defineProperty(event, "timeStamp", { value: atMs });
      fireEvent(box(), event);
    };
    fireEvent.click(box());
    type("b", 1_000);
    expect(activeText()).toBe("Bar");
    type("b", 1_100);
    expect(activeText()).toBe("Big");
    type("1", 2_000);
    type("/", 2_100);
    type("8", 2_200);
    expect(activeText()).toBe("1/8");
  });

  it("closes on a press outside, on scroll and on lost focus, but not inside a label", () => {
    render(
      <label>
        Grid
        <Grid />
      </label>,
    );
    for (const leave of [
      () => fireEvent.pointerDown(document.body),
      () => fireEvent.wheel(document.body),
      () => fireEvent.blur(box()),
    ]) {
      fireEvent.click(box());
      fireEvent.pointerDown(list()!);
      fireEvent.wheel(list()!);
      expect(list()).toBeInTheDocument();
      leave();
      expect(list()).toBeNull();
    }
    fireEvent.click(box());
    fireEvent.click(screen.getByRole("option", { name: "Off" }));
    expect(list()).toBeNull();
  });

  it("applies the same option twice when it has no current choice, and stays shut when disabled", () => {
    const onChange = vi.fn();
    const { rerender } = render(<Grid value={null} placeholder="Preset" onChange={onChange} />);
    for (let i = 0; i < 2; i += 1) {
      expect(box()).toHaveTextContent("Preset");
      fireEvent.click(box());
      fireEvent.click(screen.getByRole("option", { name: "Big" }));
    }
    expect(onChange.mock.calls).toEqual([["big"], ["big"]]);
    rerender(<Grid disabled />);
    fireEvent.click(box());
    expect(list()).toBeNull();
  });
});

const slider = () => screen.getByRole("slider");
/** jsdom has no layout: a full sweep is 100 px. */
const drag = (el: HTMLElement, deltas: ReadonlyArray<{ x?: number; y?: number; shiftKey?: boolean }>) => {
  let [clientX, clientY] = [500, 500];
  fireEvent.pointerDown(el, { button: 0, pointerId: 1, clientX, clientY });
  for (const { x = 0, y = 0, shiftKey } of deltas) {
    clientX += x;
    clientY += y;
    fireEvent.pointerMove(el, { pointerId: 1, clientX, clientY, shiftKey });
  }
  fireEvent.pointerUp(el, { pointerId: 1 });
};

describe("Slider", () => {
  const base = { label: "Volume", min: 0, max: 100, step: 1, defaultValue: 50, value: 20, showValue: true };

  it("drags in steps, fine with Shift, and commits once without a render in between", () => {
    const [onChange, onCommit, onRender] = [vi.fn(), vi.fn(), vi.fn()];
    const { container } = render(
      <Profiler id="slider" onRender={onRender}>
        <Slider {...base} onChange={onChange} onCommit={onCommit} formatValue={(v) => `${v}%`} />
      </Profiler>,
    );
    const measure = vi.spyOn(Element.prototype, "getBoundingClientRect");
    onRender.mockClear();
    drag(slider(), [{ x: 10 }, { x: 20 }, { x: 0.1 }, { x: 50, shiftKey: true }]);
    expect(onChange.mock.calls.map(([v]) => v)).toEqual([30, 50, 55]);
    expect(onCommit.mock.calls).toEqual([[55]]);
    expect(container).toHaveTextContent("55%");
    expect(slider()).toHaveAttribute("aria-valuetext", "55%");
    expect(onRender).not.toHaveBeenCalled();
    expect(measure).toHaveBeenCalledTimes(1);
  });

  it("jumps to a press beside the thumb", () => {
    const onCommit = vi.fn();
    render(<Slider {...base} onCommit={onCommit} />);
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({ left: 100, width: 200 } as DOMRect);
    fireEvent.pointerDown(slider(), { button: 0, pointerId: 1, clientX: 144 }); // on the thumb
    fireEvent.pointerUp(slider(), { pointerId: 1 });
    expect(onCommit).not.toHaveBeenCalled();
    fireEvent.pointerDown(slider(), { button: 0, pointerId: 1, clientX: 250 });
    fireEvent.pointerUp(slider(), { pointerId: 1 });
    expect(onCommit.mock.calls).toEqual([[75]]);
  });

  it("moves with the keys by at least a step, and resets on a double click", () => {
    const onCommit = vi.fn();
    render(<Slider {...base} step={5} onCommit={onCommit} />);
    for (const key of ["ArrowUp", "PageUp", "Home", "End"]) {
      fireEvent.keyDown(slider(), { key });
      fireEvent.keyUp(slider(), { key });
    }
    fireEvent.doubleClick(slider());
    expect(onCommit.mock.calls.map(([v]) => v)).toEqual([25, 75, 0, 100, 50]);
  });

  it("does nothing while disabled", () => {
    const onChange = vi.fn();
    render(<Slider {...base} disabled onChange={onChange} />);
    drag(slider(), [{ x: 30 }]);
    fireEvent.keyDown(slider(), { key: "End" });
    fireEvent.doubleClick(slider());
    expect(slider()).toHaveAttribute("tabindex", "-1");
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe("PanKnob", () => {
  const target: PreviewTarget = { kind: "track_pan", trackId: "t" };
  const mount = (value = 0) => {
    const calls: unknown[] = [];
    let preview: (v: number) => void = () => undefined;
    const controller = {
      beginParamDrag: () => (calls.push("begin"), true),
      updateParamDrag: (_: unknown, v: number) => calls.push(Number(v.toFixed(3))),
      endParamDrag: async () => void calls.push("end"),
      subscribePreviewTarget: (_: unknown, cb: (v: number) => void) => ((preview = cb), () => undefined),
    } as unknown as DawController;
    const { container } = render(<PanKnob controller={controller} target={target} value={value} label="Pan" testId="pan" />);
    const fill = () => container.querySelector(".ctl-pan__fill")!.getAttribute("d");
    return { calls, fill, preview: (v: number) => preview(v) };
  };

  it("fills from the center, and follows drags up or right", () => {
    const { calls, fill } = mount();
    expect(fill()).toBe("");
    drag(slider(), [{ x: 30 }, { y: -30 }]);
    expect(calls).toEqual(["begin", 0.5, 1, "end"]);
    expect(fill()).toMatch(/^M12\.00 2\.50A/);
    expect(slider()).toHaveAttribute("aria-valuetext", "R100");
    expect(screen.getByTestId("pan-readout")).toHaveTextContent("R100");
  });

  it("shows automation, and resets to the center in one change", () => {
    const { calls, fill, preview } = mount(-0.5);
    preview(0.25);
    expect(slider()).toHaveAttribute("aria-valuetext", "R25");
    fireEvent.doubleClick(slider());
    expect(calls).toEqual(["begin", 0, "end"]);
    expect(fill()).toBe("");
  });

  it("ends its drag when it goes away", () => {
    const { calls } = mount();
    fireEvent.pointerDown(slider(), { button: 0, pointerId: 1 });
    cleanup();
    expect(calls).toEqual(["begin", "end"]);
  });
});

describe("buttons", () => {
  it("names icon buttons, and tells on from off only for those that switch", () => {
    render(
      <>
        <Button>Add</Button>
        <IconButton label="Loop" on tone="solo">
          x
        </IconButton>
      </>,
    );
    expect(screen.getByRole("button", { name: "Add" })).not.toHaveAttribute("aria-pressed");
    expect(screen.getByRole("button", { name: "Loop", pressed: true })).toHaveAttribute("data-tip", "Loop");
  });

  it("opens the settings of a split button, and closes them again", () => {
    const onClick = vi.fn();
    render(
      <SplitButton aria-label="Metronome" on={false} onClick={onClick} menuLabel="Metronome Gain" menu={<Grid />}>
        x
      </SplitButton>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Metronome" }));
    expect(onClick).toHaveBeenCalledTimes(1);
    const arrow = screen.getByRole("button", { name: "Metronome Gain" });
    const dialog = () => screen.queryByRole("dialog", { name: "Metronome Gain" });
    fireEvent.click(arrow);
    expect(arrow).toHaveAttribute("aria-expanded", "true");
    // The list inside takes the first Escape.
    fireEvent.click(box());
    press("Escape");
    expect(list()).toBeNull();
    expect(dialog()).toBeInTheDocument();
    press("Escape");
    expect(dialog()).toBeNull();
    expect(arrow).toHaveFocus();
    fireEvent.click(arrow);
    fireEvent.pointerDown(arrow);
    fireEvent.click(arrow);
    expect(dialog()).toBeNull();
    fireEvent.click(arrow);
    fireEvent.pointerDown(document.body);
    expect(dialog()).toBeNull();
  });

  it("picks a segment", () => {
    const onChange = vi.fn();
    const segments = [{ value: "mix", label: "Mixer" }, { value: "fx", label: "Effects" }];
    render(<SegmentedControl label="View" segments={segments} value="fx" onChange={onChange} />);
    expect(screen.getByRole("button", { pressed: true })).toHaveTextContent("Effects");
    fireEvent.click(screen.getByRole("button", { name: "Mixer" }));
    expect(onChange).toHaveBeenCalledWith("mix");
  });

  it("opens the app's menu from a button, and closes it with a second press", () => {
    const onSelect = vi.fn();
    render(
      <ContextMenuProvider>
        <MenuButton items={() => [{ label: "Audio track", onSelect }]}>Add</MenuButton>
      </ContextMenuProvider>,
    );
    const button = screen.getByRole("button", { name: "Add" });
    const pressButton = () => (fireEvent.pointerDown(button), fireEvent.click(button));
    pressButton();
    expect(screen.getByRole("menu")).toBeInTheDocument();
    pressButton();
    expect(screen.queryByRole("menu")).toBeNull();
    pressButton();
    fireEvent.click(screen.getByRole("menuitem", { name: "Audio track" }));
    expect(onSelect).toHaveBeenCalledTimes(1);
  });
});
