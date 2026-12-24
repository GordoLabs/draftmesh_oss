// Walks the guided "New workspace" dialog the way a person does.

import { act, fireEvent, screen, within } from "@testing-library/react";

/** From the header: open the switcher and choose New workspace. */
export async function openNewWorkspace(): Promise<HTMLElement> {
  fireEvent.click(await screen.findByTestId("header-workspace-trigger"));
  const switcher = await screen.findByRole("dialog", { name: "Switch workspace" });
  const button = await within(switcher).findByRole("button", { name: "New workspace" });
  await act(async () => {
    fireEvent.click(button);
  });
  return screen.findByRole("dialog", { name: "New workspace" });
}

export async function typeWorkspaceName(name: string): Promise<void> {
  const field = await screen.findByRole("textbox", { name: "Workspace name" });
  await act(async () => {
    fireEvent.change(field, { target: { value: name } });
  });
}

export async function press(name: string): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name }));
  });
}

/** Next until the last step, whichever steps this server offers. */
export async function goToLastStep(): Promise<void> {
  while (screen.queryByRole("button", { name: "Next" }) !== null) await press("Next");
}

/** Accept every remaining answer and create. */
export async function finishAndCreate(): Promise<void> {
  await goToLastStep();
  await press("Create");
}
