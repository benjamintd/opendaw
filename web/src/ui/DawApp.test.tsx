import "@testing-library/jest-dom/vitest";
import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CompileDiagnosticDto } from "../contracts";
import { createDemoSongState } from "../state/demoSong";
import { MockCrdtEngine } from "../state/mockCrdtEngine";
import { TEST_SESSION, createHarness, type HarnessOptions } from "../state/testHarness";
import { DawApp } from "./DawApp";
import { DIAGNOSTIC_LABEL } from "./diagnostics";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const EQ_ID = "01940000-0000-7000-8000-000000000101";

async function mount(opts: HarnessOptions = {}) {
  const h = createHarness(opts);
  render(
    <StrictMode>
      <DawApp controller={h.controller} session={TEST_SESSION} />
    </StrictMode>,
  );
  await waitFor(() => expect(h.controller.getSnapshot().booted).toBe(true));
  return h;
}

describe("DawApp (ADR 0007 & ADR 0008)", () => {
  it("shows only the isolation banner, and never calls audio.init(), without crossOriginIsolated", async () => {
    const h = createHarness({ controller: { isCrossOriginIsolated: () => false } });
    render(<DawApp controller={h.controller} session={TEST_SESSION} />);
    expect(await screen.findByTestId("isolation-blocking-banner")).toHaveTextContent(
      /^Cross-origin isolation required — reload$/,
    );
    expect(h.audio.initCalled).toBe(false);
  });

  it.each(["pointerUp", "pointerCancel", "lostPointerCapture"] as const)(
    "commits a fader drag exactly once on %s, never mid-drag",
    async (end) => {
      const { sync, track } = await mount();
      const fader = screen.getByTestId(`mixer-gain-${track("Drums").id}`);
      fireEvent.pointerDown(fader, { pointerId: 1, button: 0, clientY: 100 });
      for (let i = 1; i <= 15; i += 1) fireEvent.pointerMove(fader, { pointerId: 1, clientY: 100 - i });
      expect(sync.appliedBatches).toHaveLength(0);
      expect(sync.livePreviewsSent).toHaveLength(15);
      fireEvent[end](fader, { pointerId: 1 });
      fireEvent.lostPointerCapture(fader, { pointerId: 1 });
      await waitFor(() => expect(sync.appliedBatches).toHaveLength(1));
    },
  );

  it("moves both faders and the readout of a track while one is dragged", async () => {
    const { track } = await mount();
    const id = track("Drums").id;
    const mixer = screen.getByTestId(`mixer-gain-${id}`);
    fireEvent.pointerDown(mixer, { pointerId: 1, button: 0, clientY: 100 });
    fireEvent.pointerMove(mixer, { pointerId: 1, clientY: 110 });
    const text = mixer.getAttribute("aria-valuetext")!;
    expect(text).not.toBe("-2.5 dB");
    expect(screen.getByTestId(`header-gain-${id}`)).toHaveAttribute("aria-valuetext", text);
    expect(screen.getByTestId(`mixer-gain-${id}-readout`)).toHaveTextContent(text.replace(" dB", ""));
  });

  it("resets on double-click and steps with the arrow keys, one batch each", async () => {
    const { sync, track } = await mount();
    const id = track("Drums").id;
    const fader = screen.getByTestId(`header-gain-${id}`);
    fireEvent.doubleClick(fader);
    await waitFor(() => expect(sync.appliedBatches).toHaveLength(1));
    expect(track("Drums").gain_db).toBe(0);
    for (let i = 0; i < 5; i += 1) fireEvent.keyDown(fader, { key: "ArrowDown" });
    fireEvent.keyUp(fader, { key: "ArrowDown" });
    await waitFor(() => expect(sync.appliedBatches).toHaveLength(2));
    expect(track("Drums").gain_db).toBeCloseTo(-3.27, 1);
  });

  it("disables Record off 48 kHz and shows N/A without a timer", async () => {
    await mount({ audio: { sampleRateHz: 44_100, hasPerfTimer: false, quantumUsMax: -1 } });
    expect(screen.getByTestId("transport-record-btn")).toBeDisabled();
    expect(screen.getByTestId("rate-mismatch-banner")).toHaveTextContent("Device 44.1 kHz — switch to 48 kHz");
    expect(screen.getByTestId("audio-load-readout")).toHaveTextContent("N/A");
  });

  it("gives each track kind its own controls, and a viewer none", async () => {
    const { controller, track } = await mount({ sync: { role: "viewer" } });
    act(() => controller.setLaneHeightMode("expanded"));
    const has = (label: string) => screen.queryByLabelText(label) !== null;
    expect(["Solo Master", "Record Arm Master", "Delete Master", "Master Output"].filter(has)).toEqual([]);
    expect(["Record Arm Room Bus", "Input Monitor Room Bus"].filter(has)).toEqual([]);
    expect(["Solo Room Bus", "Delete Room Bus", "Room Bus Output"].filter(has)).toHaveLength(3);

    expect(screen.getByText("View")).toBeInTheDocument();
    for (const label of ["Mute Drums", "Solo Drums", "Record Arm Drums", "Delete Drums", "Drums Output", "Record"]) {
      expect(screen.getByLabelText(label), label).toBeDisabled();
    }
    expect(screen.getByTestId("add-track")).toBeDisabled();
    expect(screen.getByTestId(`mixer-gain-${track("Drums").id}`)).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(screen.getByLabelText("Right panel"));
    expect(screen.queryByTestId("agent-tokens-tab")).toBeNull();
  });

  it("shows new tracks and survives closing and opening the dock", async () => {
    await mount();
    for (const item of ["Add audio track", "Add bus"]) {
      fireEvent.click(screen.getByTestId("add-track"));
      fireEvent.click(screen.getByRole("menuitem", { name: item }));
    }
    expect(await screen.findByLabelText("Mute Track 4")).toBeInTheDocument();
    expect(await screen.findByLabelText("Mute Bus 2")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "1" });
    expect(screen.queryByTestId("bottom-dock")).toBeNull();
    fireEvent.keyDown(window, { key: "1" });
    expect(screen.getByTestId("mixer-strips")).toBeInTheDocument();
  });

  it("marks the plugin a diagnostic is about, and lists all of them in the health pill", async () => {
    const kinds = Object.keys(DIAGNOSTIC_LABEL) as Array<CompileDiagnosticDto["kind"]>;
    const clipId = "01940000-0000-7000-8000-000000000201";
    const crdt = new MockCrdtEngine(createDemoSongState(), [
      { kind: "DspPoolExhausted", entityId: EQ_ID, message: "a long message from the compiler" },
      { kind: "FadeClamped", entityId: clipId, message: "clip fades proportionally clamped" },
    ]);
    await mount({ crdt });
    fireEvent.keyDown(window, { key: "2" });
    expect(screen.getByTestId(`plugin-diag-${EQ_ID}`)).toHaveAttribute("data-tip", "Too many 4-Band EQ plugins");
    expect(screen.getByTestId("diagnostics-count")).toHaveTextContent("!2");
    fireEvent.click(screen.getByTestId("diagnostics-pill"));
    const details = screen.getByTestId("health-details");
    expect(details).toHaveTextContent("Fade shortened");
    expect(details).toHaveTextContent("Kit Loop A");
    for (const kind of kinds) expect(DIAGNOSTIC_LABEL[kind].split(" ").length).toBeLessThanOrEqual(8);
  });

  it("puts all 9 eq4 parameters on its card, the HPF switch inline", async () => {
    await mount();
    fireEvent.keyDown(window, { key: "2" });
    const card = screen.getByTestId(`device-card-${EQ_ID}`);
    expect(within(card).getAllByRole("slider")).toHaveLength(8);
    expect(within(card).getByTestId(`param-led-${EQ_ID}-hpf_enabled`)).toHaveAttribute("aria-pressed", "true");
  });

  it("warns about an overrun, and about feedback while monitoring", async () => {
    const { audio, track } = await mount();
    fireEvent.click(screen.getByLabelText("Input Monitor Guitar"));
    expect(await screen.findByTestId("monitor-feedback-warning")).toHaveTextContent("Use headphones to avoid feedback");
    act(() =>
      audio.emitRecordingFinalized({
        status: "ready",
        asset: Object.values(createDemoSongState().audio_assets)[0],
        trackId: track("Guitar").id,
        clipStartSample: 0,
        assetOffsetSamples: 0,
        lengthSamples: 48_000,
        overrunCount: 2,
      }),
    );
    expect(await screen.findByTestId("overrun-warning-badge")).toHaveTextContent("Capture overrun — samples dropped");
  });

  it("undoes, redoes and reverts for real", async () => {
    const { sync, track } = await mount();
    fireEvent.click(screen.getByLabelText("Mute Bass"));
    await waitFor(() => expect(track("Bass").mute).toBe(true));
    fireEvent.keyDown(window, { key: "z", metaKey: true });
    await waitFor(() => expect(track("Bass").mute).toBe(false));
    fireEvent.keyDown(window, { key: "z", metaKey: true, shiftKey: true });
    await waitFor(() => expect(track("Bass").mute).toBe(true));

    fireEvent.click(screen.getByLabelText("Right panel"));
    const redone = sync.appliedBatches.at(-1)!;
    fireEvent.click(await screen.findByTestId(`revert-btn-${redone.batch_id}`));
    await waitFor(() => expect(track("Bass").mute).toBe(false));
    expect(await screen.findByTestId("notice")).toHaveTextContent("Reverted");
  });

  it("shows a push that took several batches as one row with one Revert", async () => {
    const { sync } = await mount();
    const id = "01940000-0000-7000-8000-00000000a001";
    vi.spyOn(sync, "fetchHistory").mockResolvedValue([
      {
        server_seq: 9, batch_id: id, group_id: id, batch_count: 8, actor_id: id, requested_by_actor_id: id,
        actor_kind: "agent", label: "Whole song", applied_count: 7_774, created_at_ms: 0,
      },
    ]);
    const revert = vi.spyOn(sync, "revertBatch");
    fireEvent.click(screen.getByLabelText("Mute Bass"));
    fireEvent.click(screen.getByLabelText("Right panel"));
    await waitFor(() => expect(screen.getByTestId("history-list")).toHaveTextContent("Whole song"));
    const button = within(screen.getByTestId("history-list")).getByRole("button");
    fireEvent.click(button);
    await waitFor(() => expect(revert).toHaveBeenCalledTimes(1));
    expect(revert.mock.calls[0]![0]).toBe(id);
  });

  it("mints an agent token once and revokes it", async () => {
    await mount();
    fireEvent.click(screen.getByLabelText("Right panel"));
    fireEvent.click(screen.getByTestId("agent-tokens-tab"));
    fireEvent.change(screen.getByLabelText("Token label"), { target: { value: "CLI Bot" } });
    fireEvent.click(screen.getByText("+ Token"));
    const invite = await screen.findByTestId("agent-invite");
    expect(invite).toHaveTextContent(/#song=\S+ Read \S+\/llms\.txt first/);
    expect(invite).toHaveTextContent(/Token for this song: daw_agent_/);
    fireEvent.click(await screen.findByLabelText("Revoke CLI Bot"));
    await waitFor(() => expect(screen.getByLabelText("Revoke CLI Bot")).toBeDisabled());
  });

  it("leaves the focus off clicked buttons, so that Space still plays", async () => {
    await mount();
    const mute = screen.getByLabelText("Mute Bass");
    expect(fireEvent.mouseDown(mute)).toBe(false); // default prevented
  });

  it("shows a tooltip only after 400 ms", async () => {
    await mount();
    vi.useFakeTimers();
    fireEvent.pointerOver(screen.getByLabelText("Record"));
    act(() => void vi.advanceTimersByTime(390));
    expect(screen.queryByRole("tooltip")).toBeNull();
    act(() => void vi.advanceTimersByTime(20));
    expect(screen.getByRole("tooltip")).toHaveTextContent("Record (R)");
  });

  it("keeps every visible text to 8 words (ADR 0008 §2.1)", async () => {
    const { controller } = await mount();
    const tooLong = () => {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      const found: string[] = [];
      while (walker.nextNode()) {
        const text = walker.currentNode.textContent!.trim();
        if (text.split(/\s+/).length > 8) found.push(text);
      }
      return found;
    };
    for (const tab of ["activity", "audio"] as const) {
      act(() => controller.toggleRightDrawerTab(tab));
      expect(tooLong()).toEqual([]);
    }
    expect(document.querySelectorAll("[title]")).toHaveLength(0);
  });
});
