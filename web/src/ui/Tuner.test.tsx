import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { TEST_SESSION, createHarness } from "../state/testHarness";
import { DawApp } from "./DawApp";
import { nearestNote } from "./Tuner";
import { chooseOption } from "./controls/testing";

afterEach(cleanup);

describe("nearestNote", () => {
  it("names the note, its offset and how far off it is", () => {
    expect(nearestNote(440, 440)).toEqual({ name: "A4", cents: 0, tone: "in" });
    expect(nearestNote(30.868, 440)).toEqual({ name: "B0", cents: 0, tone: "in" });
    expect(nearestNote(82.217, 440)).toEqual({ name: "E2", cents: -4, tone: "near" });
    expect(nearestNote(445.1, 440)).toMatchObject({ name: "A4", cents: 20, tone: "off" });
    expect(nearestNote(440, 432)).toMatchObject({ name: "A4", cents: 32, tone: "off" });
    expect(nearestNote(5, 440)).toBeNull();
  });
});

describe("tuner panel", () => {
  async function open() {
    const h = createHarness();
    render(<DawApp controller={h.controller} session={TEST_SESSION} />);
    await screen.findByTestId("transport-bar");
    await act(() => new Promise((r) => setTimeout(r)));
    return h;
  }
  const button = () => screen.queryByRole("button", { name: "Tuner" });

  it("listens only while it shows", async () => {
    const h = await open();
    expect(button()).toBeNull();
    await act(() => h.controller.toggleArmTrack(h.track("Guitar").id));
    expect(h.audio.tunerListening).toBe(false);

    fireEvent.click(button()!);
    expect(h.audio.tunerListening).toBe(true);
    expect(screen.getByTestId("tuner-note").textContent).toBe("--");
    act(() => h.audio.emitTunerPitch(82.217));
    expect(screen.getByTestId("tuner-note").textContent).toBe("E2");
    expect(screen.getByTestId("tuner-cents").textContent).toBe("-4¢");
    expect(screen.getByTestId("tuner-hz").textContent).toBe("82.2 Hz");
    expect(screen.getByTestId("tuner").dataset.tone).toBe("near");
    act(() => h.audio.emitTunerPitch(null));
    expect(screen.getByTestId("tuner-note").textContent).toBe("--");

    // Another tab hides it; the button brings it back rather than turning it off.
    act(() => h.controller.toggleRightDrawerTab("activity"));
    expect(h.audio.tunerListening).toBe(false);
    fireEvent.click(button()!);
    expect(h.audio.tunerListening).toBe(true);
    fireEvent.click(button()!);
    expect(h.audio.tunerListening).toBe(false);

    fireEvent.click(button()!);
    await act(() => h.controller.toggleArmTrack(h.track("Guitar").id));
    expect(h.audio.tunerListening).toBe(false);
    expect(button()).toBeNull();
  });

  it("uses the chosen A4", async () => {
    const h = await open();
    await act(() => h.controller.toggleArmTrack(h.track("Guitar").id));
    fireEvent.click(button()!);
    chooseOption(screen.getByLabelText("Tuner A4 reference"), "432");
    act(() => h.audio.emitTunerPitch(432));
    expect(screen.getByTestId("tuner-cents").textContent).toBe("0¢");
    expect(h.controller.getSnapshot().tunerA4Hz).toBe(432);
  });
});
