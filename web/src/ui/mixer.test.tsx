import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import React, { Profiler } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bootHarness, type HarnessOptions } from "../state/testHarness";
import { ContextMenuProvider } from "./ContextMenu";
import { MeterRegistry } from "./meterRegistry";
import { Mixer } from "./Mixer";
import { chooseOption, optionLabels } from "./controls/testing";

afterEach(cleanup);

async function mount(opts?: HarnessOptions) {
  const h = await bootHarness(opts);
  const onRender = vi.fn();
  const meterRegistry = new MeterRegistry();
  const App: React.FC = () => {
    const snapshot = React.useSyncExternalStore(
      (cb) => h.controller.subscribe(cb),
      () => h.controller.getSnapshot(),
    );
    return (
      <Profiler id="mixer" onRender={onRender}>
        <Mixer controller={h.controller} snapshot={snapshot} meterRegistry={meterRegistry} />
      </Profiler>
    );
  };
  render(<ContextMenuProvider><App /></ContextMenuProvider>);
  const track = (name: string) =>
    Object.values(h.controller.getSnapshot().song.tracks).find((t) => t.name === name && !t.deleted)!;
  const sendsOf = (name: string) =>
    Object.values(h.controller.getSnapshot().song.routes).filter((r) => !r.deleted && r.src_track_id === track(name).id);
  return { ...h, onRender, track, sendsOf };
}

describe("mixer", () => {
  it("names outputs in full, and routes a track elsewhere", async () => {
    const { track } = await mount();
    const output = screen.getByRole("combobox", { name: "Mixer Bass Output" });
    expect(output).toHaveTextContent("Master");
    expect(optionLabels(output)).toEqual(expect.arrayContaining(["None", "Room Bus", "Master"]));
    chooseOption(output, "Room Bus");
    await waitFor(() => expect(track("Bass").output_track_id).toBe(track("Room Bus").id));
    chooseOption(output, "None");
    await waitFor(() => expect(track("Bass").output_track_id).toBeNull());
  });

  it("adds a send, puts it before the fader, mutes it and removes it", async () => {
    const { sendsOf } = await mount();
    const button = screen.getByRole("button", { name: "Mixer Guitar Sends" });
    expect(button).toHaveTextContent(/^Sends$/);
    fireEvent.click(button);
    chooseOption(screen.getByRole("combobox", { name: "Mixer Guitar Add Send" }), "Room Bus");
    await waitFor(() => expect(sendsOf("Guitar")).toHaveLength(1));
    expect(button).toHaveTextContent("Sends1");

    const tap = within(screen.getByRole("group", { name: "Room Bus Send Tap" }));
    fireEvent.click(tap.getByRole("button", { name: "Post" }));
    expect(sendsOf("Guitar")[0].pre_fader).toBe(false);
    fireEvent.click(tap.getByRole("button", { name: "Pre" }));
    await waitFor(() => expect(sendsOf("Guitar")[0].pre_fader).toBe(true));
    fireEvent.click(screen.getByRole("button", { name: "Room Bus Send Mute" }));
    await waitFor(() => expect(sendsOf("Guitar")[0].mute).toBe(true));
    fireEvent.click(screen.getByRole("button", { name: "Remove Room Bus Send" }));
    await waitFor(() => expect(sendsOf("Guitar")).toHaveLength(0));
  });

  it("moves the fader and the pan without a render", async () => {
    const { controller, onRender, track } = await mount();
    const id = track("Drums").id;
    for (const testId of [`mixer-gain-${id}`, `mixer-pan-${id}`]) {
      const control = screen.getByTestId(testId);
      fireEvent.pointerDown(control, { pointerId: 1, button: 0, clientX: 0, clientY: 100 });
      onRender.mockClear();
      const before = control.getAttribute("aria-valuetext");
      for (let y = 99; y > 80; y -= 1) fireEvent.pointerMove(control, { pointerId: 1, clientX: 0, clientY: y });
      expect(control.getAttribute("aria-valuetext")).not.toBe(before);
      expect(onRender).not.toHaveBeenCalled();
      await act(async () => void fireEvent.pointerUp(control, { pointerId: 1 }));
    }
    expect(controller.getSnapshot().song.tracks[id].pan).toBeGreaterThan(0);
  });

  it("lets a viewer look but not touch", async () => {
    await mount({ sync: { role: "viewer" } });
    expect(screen.getByRole("combobox", { name: "Mixer Bass Output" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Mixer Drums Sends" }));
    expect(screen.getByRole("combobox", { name: "Mixer Drums Add Send" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Room Bus Send Mute" })).toBeDisabled();
  });
});
