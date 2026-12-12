// Settings → Policy: each workspace's `draftmesh.policy.yml`. Owners view and
// edit it in a YAML text area; everyone else views it. The web checks YAML
// syntax only — the server is the authority on what a valid policy is, and
// its refusal is shown in its own words.

import { useEffect, useState, type JSX } from "react";
import type { WorkspaceSummary } from "@draftmesh/contracts";
import type { DaemonRequest } from "../connection/connection-store";
import { workspaceDisplayName } from "../workspaces/workspace-label";
import { isOwner, type InstanceCaller } from "./instance-caller";
import { readPolicy, writePolicy, type PolicyFileView } from "./policy-api";

export interface PolicySectionProps {
  request: DaemonRequest;
  caller: InstanceCaller;
  workspaces: readonly WorkspaceSummary[];
  initialWs: string | null;
}

export const POLICY_EXAMPLE = `# draftmesh.policy.yml — workspace root. Owners edit it in Settings; it is versioned.
version: 1
rules:                       # first matching rule wins; an action it does not list falls to the agent's role
  - paths: ["contracts/**"]  # a folder rule
    actions: { approve: human, decide: human }
  - agents: ["release-bot"]  # by agent id or name (glob)
    role: collaborator
  - actions: { approve: human }   # no agents/paths: a workspace rule
`;

export const BLANK_SAVE_CONFIRM = "Saving an empty policy removes draftmesh.policy.yml from this workspace.";
export const STALE_POLICY_TEXT = "Someone changed the policy file since you opened it.";
const DISCARD_CONFIRM = "Discard your changes and reload the policy file?";

type Load =
  | { kind: "loading" }
  | { kind: "unavailable"; text: string }
  | { kind: "error"; text: string }
  | { kind: "ready"; view: PolicyFileView };

type Notice = { kind: "saved" } | { kind: "error"; text: string } | { kind: "stale" } | null;

function pickInitial(workspaces: readonly WorkspaceSummary[], initialWs: string | null): string | null {
  if (initialWs !== null && workspaces.some((w) => w.ws === initialWs)) return initialWs;
  return workspaces[0]?.ws ?? null;
}

export function PolicySection(props: PolicySectionProps): JSX.Element {
  const { request, workspaces } = props;
  const owner = isOwner(props.caller);
  const [ws, setWs] = useState<string | null>(() => pickInitial(workspaces, props.initialWs));
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [draft, setDraft] = useState("");
  const [notice, setNotice] = useState<Notice>(null);
  const [saving, setSaving] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);

  // Keep the selection valid when the workspace list changes under us.
  useEffect(() => {
    if (ws === null || !workspaces.some((w) => w.ws === ws)) setWs(pickInitial(workspaces, props.initialWs));
  }, [workspaces, ws, props.initialWs]);

  useEffect(() => {
    if (ws === null) return;
    let live = true;
    setLoad({ kind: "loading" });
    void readPolicy(request, ws).then((result) => {
      if (!live) return;
      if (result.ok) {
        setLoad({ kind: "ready", view: result.value });
        setDraft(result.value.content ?? "");
      } else if ("unavailable" in result) {
        setLoad({ kind: "unavailable", text: result.text });
      } else {
        setLoad({ kind: "error", text: result.text });
      }
    });
    return () => {
      live = false;
    };
  }, [request, ws, reloadTick]);

  const view = load.kind === "ready" ? load.view : null;
  const loaded = view?.content ?? "";
  const dirty = view !== null && draft !== loaded;

  function selectWs(next: string): void {
    if (next === ws) return;
    setNotice(null);
    setWs(next);
  }

  function reload(): void {
    if (dirty && !window.confirm(DISCARD_CONFIRM)) return;
    setNotice(null);
    setReloadTick((n) => n + 1);
  }

  async function save(): Promise<void> {
    if (view === null || ws === null || !dirty) return;
    const content = draft;
    const blank = content.trim() === "";
    setNotice(null);
    if (!blank) {
      try {
        const { parse } = await import("yaml");
        parse(content);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setNotice({ kind: "error", text: `YAML syntax error: ${message}` });
        return;
      }
    } else if (view.state !== "none" || view.contentHash !== null) {
      if (!window.confirm(BLANK_SAVE_CONFIRM)) return;
    }
    setSaving(true);
    try {
      const result = await writePolicy(request, ws, { content, baseContentHash: view.contentHash });
      if (result.ok) {
        setLoad({ kind: "ready", view: result.value });
        setDraft(result.value.content ?? "");
        setNotice({ kind: "saved" });
      } else if (result.status === 412) {
        setNotice({ kind: "stale" });
      } else {
        setNotice({ kind: "error", text: result.text });
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <section aria-labelledby="dm-settings-policy-heading" className="space-y-4">
      <div>
        <h2 id="dm-settings-policy-heading" className="text-lg font-semibold text-zinc-900 dark:text-zinc-100">
          Policy
        </h2>
        <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">
          Each workspace can hold a <code>draftmesh.policy.yml</code> file that narrows what roles and agents may do, for
          example requiring a human decision on approvals.
        </p>
      </div>

      {workspaces.length > 1 ? (
        <label className="block text-sm">
          <span className="mr-2 text-zinc-700 dark:text-zinc-300">Workspace</span>
          <select
            value={ws ?? ""}
            disabled={saving}
            onChange={(e) => selectWs(e.target.value)}
            className="rounded border border-zinc-300 bg-white px-2 py-1 text-sm dark:border-zinc-700 dark:bg-zinc-900"
          >
            {workspaces.map((w) => (
              <option key={w.ws} value={w.ws}>
                {workspaceDisplayName(w)}
              </option>
            ))}
          </select>
        </label>
      ) : null}

      {ws === null ? (
        <p className="text-sm text-zinc-600">No workspaces yet.</p>
      ) : load.kind === "loading" ? (
        <p className="text-sm text-zinc-500">Loading…</p>
      ) : load.kind === "unavailable" ? (
        <p className="text-sm text-zinc-600" data-dm-policy-status="unavailable">
          {load.text}
        </p>
      ) : load.kind === "error" ? (
        <p role="alert" className="text-sm text-red-700">
          {load.text}
        </p>
      ) : (
        <PolicyBody
          view={load.view}
          owner={owner}
          draft={draft}
          dirty={dirty}
          saving={saving}
          notice={notice}
          onDraft={(text) => {
            setDraft(text);
            if (notice?.kind === "saved") setNotice(null);
          }}
          onSave={() => void save()}
          onReload={reload}
        />
      )}
    </section>
  );
}

function StatusLine(props: { view: PolicyFileView }): JSX.Element {
  const { view } = props;
  if (view.state === "none") {
    return (
      <p className="text-sm text-zinc-600" data-dm-policy-status="none">
        No policy file. Every role uses its defaults.
      </p>
    );
  }
  if (view.state === "invalid") {
    return (
      <p className="text-sm text-red-700" data-dm-policy-status="invalid">
        This policy file has an error and is not being applied: {view.error ?? ""}
      </p>
    );
  }
  return (
    <p className="text-sm text-zinc-600" data-dm-policy-status="file">
      Saved
    </p>
  );
}

function PolicyBody(props: {
  view: PolicyFileView;
  owner: boolean;
  draft: string;
  dirty: boolean;
  saving: boolean;
  notice: Notice;
  onDraft: (text: string) => void;
  onSave: () => void;
  onReload: () => void;
}): JSX.Element {
  const { view, owner, notice } = props;
  return (
    <div className="space-y-3">
      <StatusLine view={view} />
      {owner ? (
        <>
          <textarea
            aria-label="draftmesh.policy.yml"
            value={props.draft}
            onChange={(e) => props.onDraft(e.target.value)}
            spellCheck={false}
            rows={14}
            className="block w-full rounded border border-zinc-300 bg-white p-2 font-mono text-xs leading-5 dark:border-zinc-700 dark:bg-zinc-900"
          />
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={!props.dirty || props.saving}
              onClick={props.onSave}
              className="rounded bg-zinc-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-zinc-700 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900"
            >
              Save
            </button>
            {notice?.kind === "saved" ? <span className="text-sm text-zinc-600">Saved.</span> : null}
          </div>
          {notice?.kind === "error" ? (
            <p role="alert" className="text-sm text-red-700">
              {notice.text}
            </p>
          ) : null}
          {notice?.kind === "stale" ? (
            <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-red-700">
              <span>{STALE_POLICY_TEXT}</span>
              <button
                type="button"
                onClick={props.onReload}
                className="rounded border border-zinc-300 px-2 py-0.5 text-sm text-zinc-800 hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-200"
              >
                Reload
              </button>
            </div>
          ) : null}
        </>
      ) : (
        <>
          {view.content !== null && view.content !== "" ? (
            <pre className="overflow-x-auto whitespace-pre-wrap break-words rounded border border-zinc-200 bg-zinc-50 p-2 font-mono text-xs dark:border-zinc-700 dark:bg-zinc-900">
              {view.content}
            </pre>
          ) : null}
          <p className="text-sm text-zinc-600">Only an owner can change the policy.</p>
        </>
      )}
      {view.state === "none" ? (
        <details className="text-sm">
          <summary className="cursor-pointer text-zinc-700 dark:text-zinc-300">Example</summary>
          <pre className="mt-2 overflow-x-auto rounded border border-zinc-200 bg-zinc-50 p-2 font-mono text-xs dark:border-zinc-700 dark:bg-zinc-900">
            {POLICY_EXAMPLE}
          </pre>
        </details>
      ) : null}
    </div>
  );
}
