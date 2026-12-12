// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceSummary } from "@draftmesh/contracts";
import type { DaemonRequest } from "../src/connection/connection-store";
import type { InstanceCaller } from "../src/settings/instance-caller";
import { PolicySection } from "../src/settings/policy-section";

const OWNER: InstanceCaller = { status: "ready", memberId: "m1", role: "owner", displayName: "O", authMode: "none" };
const COMMENTER: InstanceCaller = { status: "ready", memberId: "m2", role: "commenter", displayName: "C", authMode: "none" };

function ws(id: string, path: string): WorkspaceSummary {
  return { ws: id, path, state: "synced", syncEnabled: true, availability: "available", preexistingGitDetected: false, writesNotice: "x" } as unknown as WorkspaceSummary;
}
const WORKSPACES = [ws("W1", "alpha")];

const FILE = {
  path: "draftmesh.policy.yml",
  state: "file",
  content: "version: 1\nrules: []\n",
  contentHash: "hash-1",
  versionId: "v1",
};
const NONE = { path: "draftmesh.policy.yml", state: "none", content: null, contentHash: null, versionId: "v0" };

type Answer = { status: number; body: unknown };
function json({ status, body }: Answer): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** GETs answer `get` (or the next of a list); PUTs answer `put`. */
function stub(get: Answer | Answer[], put?: Answer) {
  const gets = Array.isArray(get) ? [...get] : null;
  const fn = vi.fn(async (_path: string, init?: { method?: string }) => {
    if (init?.method === "PUT") return json(put ?? { status: 500, body: {} });
    if (gets === null) return json(get as Answer);
    return json(gets.length > 1 ? gets.shift()! : gets[0]!);
  });
  return fn as unknown as DaemonRequest & typeof fn;
}

function puts(request: ReturnType<typeof stub>) {
  return request.mock.calls.filter(([, init]) => init?.method === "PUT");
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function editor(): Promise<HTMLTextAreaElement> {
  return (await screen.findByRole("textbox", { name: "draftmesh.policy.yml" })) as HTMLTextAreaElement;
}

describe("PolicySection (owner)", () => {
  it("saves an edit with the loaded contentHash and shows Saved.", async () => {
    const saved = { ...FILE, content: "version: 1\nrules: []\n# x\n", contentHash: "hash-2" };
    const request = stub({ status: 200, body: FILE }, { status: 200, body: saved });
    render(<PolicySection request={request} caller={OWNER} workspaces={WORKSPACES} initialWs="W1" />);
    const ta = await editor();
    expect(ta.value).toBe(FILE.content);
    expect(screen.getByText("Saved", { exact: true })).toBeTruthy();
    const save = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(ta, { target: { value: saved.content } });
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await screen.findByText("Saved.", { exact: true });
    const [path, init] = puts(request)[0]!;
    expect(path).toBe("/v1/workspaces/W1/policy");
    expect(JSON.parse((init as { body: string }).body)).toEqual({ content: saved.content, baseContentHash: "hash-1" });
  });

  it("sends nothing on a YAML syntax error and shows it", async () => {
    const request = stub({ status: 200, body: FILE });
    render(<PolicySection request={request} caller={OWNER} workspaces={WORKSPACES} initialWs="W1" />);
    fireEvent.change(await editor(), { target: { value: "rules: [unclosed" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText(/^YAML syntax error: /)).toBeTruthy();
    expect(puts(request)).toHaveLength(0);
  });

  it("shows Reload on 412, and Reload discards dirty edits only after a confirm", async () => {
    const request = stub(
      [
        { status: 200, body: FILE },
        { status: 200, body: { ...FILE, content: "version: 1\n# theirs\nrules: []\n", contentHash: "hash-3" } },
      ],
      { status: 412, body: { code: "precondition_failed", message: "Changed." } },
    );
    render(<PolicySection request={request} caller={OWNER} workspaces={WORKSPACES} initialWs="W1" />);
    fireEvent.change(await editor(), { target: { value: "version: 1\nrules: []\n# mine\n" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Someone changed the policy file since you opened it.")).toBeTruthy();
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect((await editor()).value).toBe("version: 1\nrules: []\n# mine\n");
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    await waitFor(async () => expect((await editor()).value).toBe("version: 1\n# theirs\nrules: []\n"));
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it("shows the 400 policy_invalid detail", async () => {
    const request = stub(
      { status: 200, body: FILE },
      { status: 400, body: { code: "bad_request", message: "Bad request.", detail: "policy_invalid: rules[0].actions: unknown action" } },
    );
    render(<PolicySection request={request} caller={OWNER} workspaces={WORKSPACES} initialWs="W1" />);
    fireEvent.change(await editor(), { target: { value: "version: 1\nrules: [{actions: {zap: human}}]\n" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("policy_invalid: rules[0].actions: unknown action")).toBeTruthy();
  });

  it("asks before a blank save removes the file; declining sends nothing", async () => {
    const request = stub({ status: 200, body: FILE }, { status: 200, body: NONE });
    render(<PolicySection request={request} caller={OWNER} workspaces={WORKSPACES} initialWs="W1" />);
    fireEvent.change(await editor(), { target: { value: "  \n" } });
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(confirm).toHaveBeenCalledWith("Saving an empty policy removes draftmesh.policy.yml from this workspace."));
    expect(puts(request)).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("No policy file. Every role uses its defaults.");
    const [, init] = puts(request)[0]!;
    expect(JSON.parse((init as { body: string }).body)).toEqual({ content: "  \n", baseContentHash: "hash-1" });
    expect((await editor()).value).toBe("");
  });

  it("shows the Example only when there is no file, and reloads on workspace change", async () => {
    const request = vi.fn(async (path: string) =>
      json({ status: 200, body: path.includes("W2") ? FILE : NONE }),
    ) as unknown as DaemonRequest & ReturnType<typeof vi.fn>;
    render(<PolicySection request={request} caller={OWNER} workspaces={[ws("W1", "alpha"), ws("W2", "beta")]} initialWs="W1" />);
    expect(await screen.findByText("No policy file. Every role uses its defaults.")).toBeTruthy();
    expect(screen.getByText("Example")).toBeTruthy();
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "W2" } });
    await waitFor(async () => expect((await editor()).value).toBe(FILE.content));
    expect(screen.queryByText("Example")).toBeNull();
    expect(request.mock.calls.map(([p]) => p)).toEqual(["/v1/workspaces/W1/policy", "/v1/workspaces/W2/policy"]);
  });
});

describe("PolicySection (saving)", () => {
  it("locks the workspace picker while a save is in flight", async () => {
    let release: (r: Response) => void = () => {};
    const request = vi.fn((_path: string, init?: { method?: string }) =>
      init?.method === "PUT" ? new Promise<Response>((res) => (release = res)) : Promise.resolve(json({ status: 200, body: FILE })),
    ) as unknown as DaemonRequest & ReturnType<typeof vi.fn>;
    render(<PolicySection request={request} caller={OWNER} workspaces={[ws("W1", "alpha"), ws("W2", "beta")]} initialWs="W1" />);
    fireEvent.change(await editor(), { target: { value: "version: 1\nrules: []\n# y\n" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect((screen.getByRole("combobox") as HTMLSelectElement).disabled).toBe(true));
    release(json({ status: 200, body: FILE }));
    await waitFor(() => expect((screen.getByRole("combobox") as HTMLSelectElement).disabled).toBe(false));
  });
});

describe("PolicySection (others)", () => {
  it("is read-only for a commenter", async () => {
    render(<PolicySection request={stub({ status: 200, body: FILE })} caller={COMMENTER} workspaces={WORKSPACES} initialWs="W1" />);
    expect(await screen.findByText("Only an owner can change the policy.")).toBeTruthy();
    expect(screen.getByText(/rules: \[\]/).tagName).toBe("PRE");
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  });

  it("fails closed for an unknown caller", async () => {
    render(<PolicySection request={stub({ status: 200, body: FILE })} caller={{ status: "unknown", authMode: null }} workspaces={WORKSPACES} initialWs="W1" />);
    expect(await screen.findByText("Only an owner can change the policy.")).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("shows the unavailable text on 404", async () => {
    render(<PolicySection request={stub({ status: 404, body: "Not Found" })} caller={OWNER} workspaces={WORKSPACES} initialWs="W1" />);
    expect(await screen.findByText("Policy files are not available on this server.")).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("shows the error line for an invalid file", async () => {
    const invalid = { ...FILE, state: "invalid", error: "rules: must be an array" };
    render(<PolicySection request={stub({ status: 200, body: invalid })} caller={OWNER} workspaces={WORKSPACES} initialWs="W1" />);
    const line = await screen.findByText("This policy file has an error and is not being applied: rules: must be an array");
    expect(line.className).toContain("text-red-700");
  });
});
