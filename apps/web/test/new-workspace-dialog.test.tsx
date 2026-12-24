// @vitest-environment jsdom
//
// The guided "New workspace" dialog on its own: moving between steps, focus,
// and the ways a create must NOT happen. The wire (bodies, scaffolds, uploads)
// is covered through the shell in cloud-workspace-create.test.tsx and
// workspace-create-kind.test.tsx.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DatastoreJson } from "../src/settings/datastores-api";
import { NewWorkspaceDialog } from "../src/ui/new-workspace-dialog";
import type { CloudWorkspaceCreator, CreateWorkspaceResult } from "../src/workspaces/cloud-workspace-create";
import { wsSummary } from "./helpers";
import { finishAndCreate, goToLastStep, press, typeWorkspaceName } from "./new-workspace-flow";

const DS_DEFAULT: DatastoreJson = { id: "default", name: "Default", kind: "file", durable: true, label: "file:data", builtin: true, createdAt: null };
const DS_TEAM: DatastoreJson = { id: "ds1", name: "Team bucket", kind: "s3", durable: true, label: "s3://team", builtin: false, createdAt: 10 };

const unreachable = async (): Promise<CreateWorkspaceResult> => ({ ok: false, failure: { kind: "unreachable" } });

async function open(
  options: {
    create?: CloudWorkspaceCreator["create"];
    uploadDoc?: CloudWorkspaceCreator["uploadDoc"];
    listDatastores?: () => Promise<DatastoreJson[] | null>;
  } = {}
) {
  const create = vi.fn(options.create ?? unreachable);
  const onCreated = vi.fn();
  const onClose = vi.fn();
  await act(async () => {
    render(
      <NewWorkspaceDialog
        creator={{ create, uploadDoc: options.uploadDoc ?? (async () => ({ ok: true, versionId: "v1" })) }}
        {...(options.listDatastores !== undefined ? { listDatastores: options.listDatastores } : {})}
        onCreated={onCreated}
        onClose={onClose}
      />
    );
  });
  return { create, onCreated, onClose };
}

const nameField = () => screen.getByRole("textbox", { name: "Workspace name" }) as HTMLInputElement;
const radio = (name: string) => screen.getByRole("radio", { name }) as HTMLInputElement;

async function pickFolder(names: string[] = ["a.md"]): Promise<void> {
  const files = names.map((name) => {
    const file = new File(["# A"], name);
    Object.defineProperty(file, "webkitRelativePath", { value: `notes/${name}` });
    Object.defineProperty(file, "text", { value: async () => "# A" });
    return file;
  });
  const input = screen.getByTestId("cloud-workspace-folder-input");
  Object.defineProperty(input, "files", { value: files, configurable: true });
  await act(async () => {
    fireEvent.change(input);
  });
}

afterEach(cleanup);

describe("NewWorkspaceDialog: steps", () => {
  it("needs a name before Next, and focuses each step's answer", async () => {
    await open();
    expect(document.activeElement).toBe(nameField());
    const next = screen.getByRole("button", { name: "Next" }) as HTMLButtonElement;
    expect(next.disabled).toBe(true);
    await typeWorkspaceName("   ");
    expect(next.disabled).toBe(true);
    await typeWorkspaceName("Plans");
    await press("Next");
    expect(document.activeElement).toBe(radio("Project"));
    await press("Next");
    // The heading, not a control: a travelling Enter has nothing to press.
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Add documents" }));
  });

  it("Back keeps every answer, and the last step restates them", async () => {
    await open({ listDatastores: async () => [DS_DEFAULT, DS_TEAM] });
    await typeWorkspaceName("Plans");
    await press("Next");
    fireEvent.click(radio("Dashboard"));
    await press("Next");
    fireEvent.click(radio("Team bucket"));
    await press("Next");
    await pickFolder();
    expect(screen.getByLabelText("Summary").textContent).toBe("NamePlansTypeDashboardStorageTeam bucket");

    await press("Back");
    expect(radio("Team bucket").checked).toBe(true);
    await press("Back");
    expect(radio("Dashboard").checked).toBe(true);
    await press("Back");
    expect(nameField().value).toBe("Plans");
    expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
    await goToLastStep();
    expect(screen.getByText("1 document from notes")).toBeTruthy();
  });

  it("sends nothing before Create", async () => {
    const { create } = await open();
    await typeWorkspaceName("Plans");
    // Enter in the field is an implicit form submit.
    await act(async () => {
      fireEvent.submit(nameField().form!);
    });
    expect(screen.getByRole("radiogroup", { name: "Workspace type" })).toBeTruthy();
    await press("Next");
    expect(create).not.toHaveBeenCalled();
    await press("Create");
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith("Plans", undefined, { kind: "project" });
  });

  it("a double-click on Next, or a held Enter, does not create", async () => {
    const { create } = await open();
    await typeWorkspaceName("Plans");
    await goToLastStep();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Create" }), { detail: 2 });
    });
    expect(create).not.toHaveBeenCalled();
    // `fireEvent` returns false when the default (the submit) was prevented.
    expect(fireEvent.keyDown(screen.getByRole("button", { name: "Create" }), { key: "Enter", repeat: true })).toBe(false);
    expect(fireEvent.keyDown(screen.getByRole("button", { name: "Create" }), { key: "Enter" })).toBe(true);
  });

  it("the second half of a double-click on Next does not skip a question", async () => {
    await open();
    await typeWorkspaceName("Plans");
    const next = screen.getByRole("button", { name: "Next" });
    await act(async () => {
      fireEvent.click(next, { detail: 1 });
    });
    await act(async () => {
      fireEvent.click(next, { detail: 2 });
    });
    expect(screen.getByRole("radiogroup", { name: "Workspace type" })).toBeTruthy();
  });

  it("Tab comes back into the dialog after a click parked focus on <body>", async () => {
    await open();
    nameField().blur();
    expect(document.activeElement).toBe(document.body);
    fireEvent.keyDown(document.body, { key: "Tab" });
    expect(document.activeElement).toBe(nameField());
  });

  it("a datastore list that arrives late does not move the person off their step", async () => {
    let answer: (list: DatastoreJson[]) => void = () => undefined;
    await open({ listDatastores: () => new Promise((resolve) => { answer = resolve; }) });
    await typeWorkspaceName("Plans");
    await goToLastStep();
    expect(screen.getByText("Step 3 of 3")).toBeTruthy();
    await act(async () => answer([DS_DEFAULT, DS_TEAM]));
    expect(screen.getByText("Step 4 of 4")).toBeTruthy();
    expect(screen.getByLabelText("Summary").textContent).toContain("StorageDefault");
    await press("Back");
    expect(screen.getByRole("radiogroup", { name: "Storage" })).toBeTruthy();
  });

  it("Tab stays inside, counting a radio group as one stop", async () => {
    await open();
    await typeWorkspaceName("Plans");
    await press("Next");
    const next = screen.getByRole("button", { name: "Next" });
    fireEvent.keyDown(radio("Project"), { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(next);
    fireEvent.keyDown(next, { key: "Tab" });
    expect(document.activeElement).toBe(radio("Project"));
  });
});

describe("NewWorkspaceDialog: leaving and failing", () => {
  it("Escape and Cancel close it; a backdrop click does not", async () => {
    const { onClose } = await open();
    fireEvent.click(screen.getByRole("presentation"));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    await press("Cancel");
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("cannot be left while the workspace is being created", async () => {
    const { onClose } = await open({ create: () => new Promise(() => undefined) });
    await typeWorkspaceName("Plans");
    await finishAndCreate();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    expect((screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows a refusal's message verbatim, and focus stays inside", async () => {
    await open({
      create: async () => ({
        ok: false,
        failure: {
          kind: "envelope",
          envelope: { code: "forbidden", action: "forbidden", message: "You can't create workspaces here.", retryable: false },
        },
      }),
    });
    await typeWorkspaceName("Plans");
    await finishAndCreate();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("You can't create workspaces here.");
    expect(within(alert).queryByRole("link")).toBeNull();
    expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true);
  });

  it("a failed create whose list re-read also fails keeps the pick: the retry still targets it", async () => {
    const list = vi.fn<() => Promise<DatastoreJson[] | null>>()
      .mockResolvedValueOnce([DS_DEFAULT, DS_TEAM])
      .mockResolvedValue(null);
    const { create } = await open({ listDatastores: list });
    await typeWorkspaceName("Plans");
    await press("Next");
    await press("Next");
    fireEvent.click(radio("Team bucket"));
    await finishAndCreate();
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    await press("Create");
    expect(create.mock.calls.map((c) => c[2]?.datastore)).toEqual(["ds1", "ds1"]);
  });

  it("a slow upload can be stopped: the workspace opens once and no further file is sent", async () => {
    let finishFirst: () => void = () => undefined;
    const uploadDoc = vi.fn<CloudWorkspaceCreator["uploadDoc"]>(
      () => new Promise((resolve) => { finishFirst = () => resolve({ ok: true, versionId: "v1" }); })
    );
    const { onCreated } = await open({
      create: async () => ({ ok: true, workspace: wsSummary({ ws: "01NEW", path: "/srv/plans", state: "synced", syncEnabled: true }) }),
      uploadDoc,
    });
    await typeWorkspaceName("Plans");
    await goToLastStep();
    await pickFolder(["a.md", "b.md"]);
    await press("Create");
    expect(screen.getByRole("status").textContent).toBe("Uploading 1 of 2…");
    // The second half of a double-click on Create lands here: ignored.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Stop uploading" }), { detail: 2 });
    });
    expect(onCreated).not.toHaveBeenCalled();
    await press("Stop uploading");
    expect(onCreated).toHaveBeenCalledWith("01NEW");
    await act(async () => finishFirst());
    expect(uploadDoc).toHaveBeenCalledTimes(1);
    expect(onCreated).toHaveBeenCalledTimes(1);
  });

  it("stopping an upload still shows the files that had already failed", async () => {
    let calls = 0;
    const { onCreated } = await open({
      create: async () => ({ ok: true, workspace: wsSummary({ ws: "01NEW", path: "/srv/plans", state: "synced", syncEnabled: true }) }),
      uploadDoc: async () =>
        ++calls === 1 ? { ok: false, failure: { kind: "unreachable" } } : new Promise(() => undefined),
    });
    await typeWorkspaceName("Plans");
    await goToLastStep();
    await pickFolder(["a.md", "b.md", "c.md"]);
    await press("Create");
    await press("Stop uploading");
    expect(screen.getByText("a.md: Can’t reach DraftMesh right now.")).toBeTruthy();
    expect(onCreated).not.toHaveBeenCalled();
    await press("Done");
    expect(onCreated).toHaveBeenCalledTimes(1);
  });

  it("once the workspace exists, Escape goes to it instead of discarding it", async () => {
    const { onClose, onCreated } = await open({
      create: async () => ({ ok: true, workspace: wsSummary({ ws: "01NEW", path: "/srv/plans", state: "synced", syncEnabled: true }) }),
      uploadDoc: async () => ({ ok: false, failure: { kind: "unreachable" } }),
    });
    await typeWorkspaceName("Plans");
    await goToLastStep();
    await pickFolder();
    await press("Create");
    expect(await screen.findByText("1 file could not be uploaded.")).toBeTruthy();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onCreated).toHaveBeenCalledWith("01NEW");
    expect(onClose).not.toHaveBeenCalled();
  });
});
