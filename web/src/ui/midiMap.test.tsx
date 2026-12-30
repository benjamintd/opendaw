import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { TEST_SESSION, createHarness, type HarnessOptions } from "../state/testHarness";
import { chooseOption } from "./controls/testing";
import { DawApp } from "./DawApp";

afterEach(cleanup);

function fakeMidi() {
  const input = {
    id: "ctrl-1",
    name: "Studio Pad",
    state: "connected",
    onmidimessage: null as ((e: { data: Uint8Array; timeStamp: number }) => void) | null,
  };
  const inputs = new Map([["ctrl-1", input]]);
  const access = { inputs, onstatechange: null as (() => void) | null };
  const send = (...data: number[]) =>
    act(() => {
      input.onmidimessage?.({ data: Uint8Array.from(data), timeStamp: performance.now() });
    });
  return { send, requestMidi: async () => access as unknown as MIDIAccess };
}

function makeMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
  };
}

async function mount(opts: HarnessOptions = {}) {
  const midi = fakeMidi();
  const storage = makeMemoryStorage();
  const h = createHarness({
    ...opts,
    controller: {
      requestMidi: midi.requestMidi,
      storage,
      ...opts.controller,
    },
  });
  render(<DawApp controller={h.controller} session={TEST_SESSION} />);
  await waitFor(() => expect(h.controller.getSnapshot().booted).toBe(true));
  return { ...h, midi, storage };
}

describe("MIDI Map Mode UI & Right-Click MIDI Learn (PRD 0021 §2.4)", () => {
  it("toggles MIDI Map Mode via Cmd+M and Transport button, learns by click, shows badge, and clears with Backspace", async () => {
    const m = await mount();
    const drums = m.track("Drums").id;

    // Enter MIDI Map Mode via Cmd+M
    fireEvent.keyDown(window, { key: "m", metaKey: true });
    expect(screen.getByTestId("midi-map-inspector")).toBeVisible();
    expect(screen.getByTestId("transport-midi-map-btn")).toHaveAttribute("aria-pressed", "true");
    await waitFor(() => expect(m.controller.getSnapshot().midiStatus).toBe("ready"));

    // Click Mute button in MIDI Map Mode -> arms Listening without actually muting!
    const muteBtn = screen.getByRole("button", { name: "Mute Drums" });
    fireEvent.pointerDown(muteBtn, { button: 0 });
    expect(m.controller.getSnapshot().song.tracks[drums].mute).toBe(false);
    expect(screen.getByTestId("midi-learn-banner")).toHaveTextContent("Listening: Drums · Mute");
    expect(screen.getAllByTestId(`midi-badge-track_mute:${drums}`)[0]).toHaveTextContent("Listening…");

    // Incoming MIDI Note 36 binds immediately
    m.midi.send(0x90, 36, 127);
    expect(screen.queryByTestId("midi-learn-banner")).toBeNull();
    expect(screen.getAllByTestId(`midi-badge-track_mute:${drums}`)[0]).toHaveTextContent("N36");
    expect(screen.getByTestId("midi-mappings-list")).toHaveTextContent("Drums · Mute");

    // Pressing Backspace removes the selected mapping
    fireEvent.keyDown(window, { key: "Backspace" });
    expect(m.controller.getSnapshot().midiMappings).toHaveLength(0);
    expect(screen.queryByTestId(`midi-badge-track_mute:${drums}`)).toBeNull();

    // Escape exits MIDI Map Mode
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("midi-map-inspector")).toBeNull();
  });

  it("supports right-click MIDI Learn and Clear MIDI Mapping on faders and switches, plus inspector inline editing", async () => {
    const m = await mount();
    const drums = m.track("Drums").id;

    // Right-click Track Gain fader -> "MIDI Learn"
    fireEvent.contextMenu(screen.getByTestId(`header-gain-${drums}`));
    fireEvent.click(screen.getByRole("menuitem", { name: "MIDI Learn" }));
    await waitFor(() => expect(m.controller.getSnapshot().midiStatus).toBe("ready"));
    expect(screen.getAllByTestId(`midi-badge-track_gain:${drums}`)[0]).toHaveTextContent("Listening…");

    // Move CC 74 -> binds
    m.midi.send(0xb0, 74, 80);
    expect(m.controller.getSnapshot().midiMappings).toHaveLength(1);
    const mappingId = m.controller.getSnapshot().midiMappings[0].id;

    // Right-click again now offers "Clear MIDI Mapping"
    fireEvent.contextMenu(screen.getByTestId(`header-gain-${drums}`));
    const menu = within(screen.getByTestId("context-menu"));
    expect(menu.getByRole("menuitem", { name: "Clear MIDI Mapping" })).toBeVisible();

    // Open MIDI Map Mode inspector and edit Mode, Min, Max, Invert, Takeover Mode
    fireEvent.keyDown(screen.getByTestId("context-menu"), { key: "Escape" });
    fireEvent.click(screen.getByTestId("transport-midi-map-btn"));
    chooseOption(screen.getByTestId(`midi-mapping-mode-${mappingId}`), "Toggle");
    fireEvent.change(screen.getByTestId(`midi-mapping-min-${mappingId}`), { target: { value: "25" } });
    fireEvent.change(screen.getByTestId(`midi-mapping-max-${mappingId}`), { target: { value: "75" } });
    fireEvent.click(screen.getByTestId(`midi-mapping-invert-${mappingId}`));
    fireEvent.click(screen.getByRole("button", { name: "Pickup" }));

    expect(m.controller.getSnapshot().midiTakeoverMode).toBe("pickup");
    expect(m.controller.getSnapshot().midiMappings[0]).toMatchObject({
      mode: "toggle",
      minU: 0.25,
      maxU: 0.75,
      invert: true,
    });

    // Export JSON, remove mapping, then Import JSON back
    fireEvent.click(screen.getByTestId("midi-map-export-btn"));
    const json = (screen.getByTestId("midi-map-json-input") as HTMLTextAreaElement).value;
    fireEvent.click(screen.getByTestId(`midi-mapping-remove-${mappingId}`));
    expect(m.controller.getSnapshot().midiMappings).toHaveLength(0);

    fireEvent.change(screen.getByTestId("midi-map-json-input"), { target: { value: json } });
    fireEvent.click(screen.getByTestId("midi-map-apply-json-btn"));
    expect(m.controller.getSnapshot().midiMappings).toHaveLength(1);
    expect(screen.getByTestId("midi-map-json-status")).toHaveTextContent("Imported 1 mapping");
  });

  it("disables MIDI Map Mode button and hides MIDI Learn menu for viewer role", async () => {
    const m = await mount({ sync: { role: "viewer" } });
    const drums = m.track("Drums").id;

    expect(screen.getByTestId("transport-midi-map-btn")).toBeDisabled();
    fireEvent.keyDown(window, { key: "m", metaKey: true });
    expect(screen.queryByTestId("midi-map-inspector")).toBeNull();

    fireEvent.contextMenu(screen.getByTestId(`header-gain-${drums}`));
    expect(screen.queryByRole("menuitem", { name: "MIDI Learn" })).toBeNull();
  });
});
