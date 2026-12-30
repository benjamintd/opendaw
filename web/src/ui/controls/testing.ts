/** For tests of components that hold a `Select`. */

import { fireEvent, within } from "@testing-library/react";

/** The labels of all options, which opens the list and closes it again. */
export function optionLabels(select: HTMLElement): string[] {
  fireEvent.click(select);
  const labels = within(select.parentElement!).getAllByRole("option").map((o) => o.textContent ?? "");
  fireEvent.click(select);
  return labels;
}

/** Picks the option called `label`, as a click on the button and then on the option does. Not inside `act`, which puts off the open list. */
export function chooseOption(select: HTMLElement, label: string): void {
  fireEvent.click(select);
  fireEvent.click(within(select.parentElement!).getByRole("option", { name: label }));
}
