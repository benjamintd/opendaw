import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { TEST_SESSION, createHarness, type HarnessOptions } from "../state/testHarness";
import { DawApp } from "./DawApp";

afterEach(cleanup);

async function mount(opts: HarnessOptions = {}) {
  const h = createHarness(opts);
  render(<DawApp controller={h.controller} session={TEST_SESSION} />);
  await waitFor(() => expect(h.controller.getSnapshot().booted).toBe(true));
  fireEvent.click(screen.getByRole("button", { name: "Right panel" }));
  return { ...h, snap: () => h.controller.getSnapshot() };
}

const tabs = () => within(screen.getByRole("group", { name: "Right panel tabs" }));

describe("right panel", () => {
  it("changes tabs, and stays open on a click on the current one", async () => {
    const { snap } = await mount();
    fireEvent.click(tabs().getByRole("button", { name: "Audio" }));
    fireEvent.click(tabs().getByRole("button", { name: "Audio" }));
    expect(snap()).toMatchObject({ rightDrawerOpen: true, rightDrawerTab: "audio" });
    expect(tabs().getByRole("button", { name: "Audio" })).toHaveAttribute("aria-pressed", "true");
  });

  it("sets the input channel, and nudges the latency", async () => {
    const { snap } = await mount();
    fireEvent.click(tabs().getByRole("button", { name: "Audio" }));
    const channels = within(screen.getByRole("group", { name: "Input channels" }));
    fireEvent.click(channels.getByRole("button", { name: "Stereo" }));
    expect(snap().inputChannelMode).toBe("stereo");
    const before = snap().rtlSamples ?? 0;
    fireEvent.click(screen.getByRole("button", { name: "RTL +16 samples" }));
    expect(snap().rtlSamples).toBe(before + 16);
    expect(screen.getByTestId("rtl-readout")).toHaveTextContent(`${snap().rtlSamples} smp`);
  });

  it("gives a viewer the history, without Revert and Export", async () => {
    const id = "01940000-0000-7000-8000-00000000a001";
    await mount({
      sync: {
        role: "viewer",
        initialHistory: [{
          server_seq: 1, batch_id: id, group_id: id, batch_count: 1, actor_id: id, requested_by_actor_id: id,
          actor_kind: "agent", label: "Add bass", applied_count: 1, created_at_ms: 0,
        }],
      },
    });
    expect(tabs().getAllByRole("button").map((b) => b.textContent)).toEqual(["Activity", "Audio"]);
    const history = within(screen.getByTestId("history-list"));
    expect(await history.findByText("Add bass")).toBeVisible();
    expect(history.getByRole("img", { name: "Agent" })).toBeVisible();
    expect(history.queryByRole("button")).toBeNull();
  });

  it("shows the bars of the range in whole beats", async () => {
    await mount();
    fireEvent.click(tabs().getByRole("button", { name: "Export" }));
    expect(screen.getByTestId("export-range-readout")).toHaveTextContent(/^Bars \d+\.\d+–\d+\.\d+$/);
  });
});
