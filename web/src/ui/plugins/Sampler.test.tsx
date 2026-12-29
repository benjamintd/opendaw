import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { SAMPLE_PACKS } from "../../audio/shared/packs";
import { TEST_SESSION, createHarness } from "../../state/testHarness";
import { instrumentUri } from "../../state/notes";
import { DawApp } from "../DawApp";

afterEach(cleanup);

it("adds a piano track that shows its credit and how far it has loaded", async () => {
  const h = createHarness();
  render(<DawApp controller={h.controller} session={TEST_SESSION} />);
  await waitFor(() => expect(h.controller.getSnapshot().booted).toBe(true));
  fireEvent.keyDown(window, { key: "2" });
  await act(() => h.controller.addTrack("piano"));
  const { song, selectedTrackId } = h.controller.getSnapshot();
  expect(song.tracks[selectedTrackId!]).toMatchObject({ kind: "midi", name: "Piano 1" });
  expect(instrumentUri(song, selectedTrackId!)).toBe("daw://builtin/sampler");

  expect(screen.getByText("Grand Piano", { selector: ".daw-device-card__title" })).toBeInTheDocument();
  expect(screen.getByText(SAMPLE_PACKS[0].credit)).toBeVisible();
  const progress = () => screen.queryByRole("progressbar", { name: "Loading samples" });
  expect(progress()).toBeNull();
  act(() => h.audio.emitPackProgress({ loaded: 30, total: 120 }));
  expect(progress()).toHaveAttribute("aria-valuenow", "25");
  expect(screen.getByText("Loading 25%")).toBeInTheDocument();
  act(() => h.audio.emitPackProgress({ loaded: 120, total: 120 }));
  expect(progress()).toBeNull();
});
