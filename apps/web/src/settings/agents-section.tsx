// Settings → Agents.
//
// Lists the server's agents; an owner adds agents (the token and the
// server-built `claude mcp add …` command are shown ONCE), changes their role,
// and disables or enables them. Every member manages their own personal tokens
// here as well.
//
// Raw token values live only in the one-time result panels' state: "Done"
// clears them, and nothing here logs, stores, or puts them in a URL. The
// `mcpCommand` is shown exactly as the server returned it; the web never
// rebuilds it.

import { useEffect, useState, type FormEvent, type JSX } from "react";
import type { DaemonRequest } from "../connection/connection-store";
import { isOwner, type InstanceCaller } from "./instance-caller";
import { instanceCall } from "./instance-errors";
import {
  createAgent,
  createToken,
  listAgents,
  listTokens,
  revokeToken,
  updateAgent,
  type AgentJson,
  type AgentRole,
  type TokenJson,
} from "./agents-api";

export interface AgentsSectionProps {
  request: DaemonRequest;
  caller: InstanceCaller;
}

type Load<T> = { status: "loading" } | { status: "error"; text: string } | { status: "ready"; value: T };

const AGENT_ROLES: readonly { value: AgentRole; label: string }[] = [
  { value: "reader", label: "Reader" },
  { value: "reviewer", label: "Reviewer" },
  { value: "collaborator", label: "Collaborator" },
];

const BUTTON =
  "rounded border border-zinc-200 bg-white px-2.5 py-1 text-[12px] font-medium text-zinc-700 hover:bg-zinc-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:opacity-40";
const PRIMARY =
  "rounded bg-zinc-900 px-2.5 py-1 text-[12px] font-medium text-white hover:bg-zinc-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 disabled:opacity-40";
const FIELD =
  "rounded border border-zinc-300 bg-white px-2 py-1 text-[12px] focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500";
const LABEL = "block text-[11px] font-medium text-zinc-600";
const ERROR = "text-[12px] text-red-700";

function roleLabel(role: string): string {
  return AGENT_ROLES.find((r) => r.value === role)?.label ?? role;
}

function isAgentRole(v: string): v is AgentRole {
  return AGENT_ROLES.some((r) => r.value === v);
}

function dateText(ms: number | null): string {
  if (ms === null) return "Never";
  return new Date(ms).toLocaleDateString();
}

/** Member id → display name, best effort: a failed load leaves the map empty. */
function parseMemberNames(body: unknown): Map<string, string> | null {
  if (body === null || typeof body !== "object") return null;
  const raw = (body as Record<string, unknown>)["members"];
  if (!Array.isArray(raw)) return null;
  const names = new Map<string, string>();
  for (const item of raw) {
    if (item === null || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    if (typeof r["id"] === "string" && typeof r["displayName"] === "string" && r["displayName"] !== "") {
      names.set(r["id"], r["displayName"]);
    }
  }
  return names;
}

/** A positive whole number of days, null for blank, "invalid" otherwise. */
function parseTtl(text: string): number | null | "invalid" {
  const t = text.trim();
  if (t === "") return null;
  if (!/^\d+$/.test(t)) return "invalid";
  const n = Number(t);
  return Number.isSafeInteger(n) && n > 0 ? n : "invalid";
}

function CopyButton({ text, label }: { text: string; label: string }): JSX.Element {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      setState("copied");
    } catch {
      setState("failed");
    }
  }
  return (
    <span className="inline-flex items-center gap-2">
      <button type="button" className={BUTTON} aria-label={label} onClick={() => void copy()}>
        Copy
      </button>
      {state === "copied" ? <span className="text-[11px] text-zinc-600">Copied</span> : null}
      {state === "failed" ? <span className="text-[11px] text-red-700">Copy failed. Select it and copy it yourself.</span> : null}
    </span>
  );
}

function OnceWarning(): JSX.Element {
  return <p className="text-[12px] font-semibold text-zinc-900">Copy this now. It is shown once.</p>;
}

export function AgentsSection({ request, caller }: AgentsSectionProps): JSX.Element {
  const owner = isOwner(caller);
  const ready = caller.status === "ready";

  const [agents, setAgents] = useState<Load<AgentJson[]>>({ status: "loading" });
  const [memberNames, setMemberNames] = useState<Map<string, string>>(new Map());
  const [agentsAttempt, setAgentsAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    setAgents({ status: "loading" });
    void listAgents(request).then((r) => {
      if (!live) return;
      setAgents(r.ok ? { status: "ready", value: r.value } : { status: "error", text: r.text });
    });
    void instanceCall(request, "/v1/instance/members", undefined, "Loading members", parseMemberNames).then((r) => {
      if (live && r.ok) setMemberNames(r.value);
    });
    return () => {
      live = false;
    };
  }, [request, agentsAttempt]);

  // ---- add agent (owner) ----
  const [newName, setNewName] = useState("");
  const [newRole, setNewRole] = useState<AgentRole>("collaborator");
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const [agentSecret, setAgentSecret] = useState<{ name: string; token: string; mcpCommand: string } | null>(null);

  async function onAddAgent(e: FormEvent): Promise<void> {
    e.preventDefault();
    const name = newName.trim();
    if (name === "" || adding) return;
    setAdding(true);
    setAddError(null);
    const r = await createAgent(request, { name, role: newRole });
    setAdding(false);
    if (!r.ok) {
      setAddError(r.text);
      return;
    }
    setAgentSecret({ name: r.value.agent.name, token: r.value.token, mcpCommand: r.value.mcpCommand });
    setNewName("");
    setNewRole("collaborator");
    setAgents((prev) => (prev.status === "ready" ? { status: "ready", value: [...prev.value, r.value.agent] } : prev));
  }

  // ---- per-row (owner) ----
  const [rowPending, setRowPending] = useState<string | null>(null);
  const [rowError, setRowError] = useState<{ id: string; text: string } | null>(null);
  const [confirmDisable, setConfirmDisable] = useState<string | null>(null);

  function replaceAgent(next: AgentJson): void {
    setAgents((prev) =>
      prev.status === "ready" ? { status: "ready", value: prev.value.map((a) => (a.id === next.id ? next : a)) } : prev,
    );
  }

  async function patchAgent(agent: AgentJson, patch: { role?: AgentRole; disabled?: boolean }): Promise<void> {
    setRowPending(agent.id);
    setRowError(null);
    const r = await updateAgent(request, agent.id, patch);
    setRowPending(null);
    setConfirmDisable(null);
    if (!r.ok) {
      setRowError({ id: agent.id, text: r.text });
      return;
    }
    replaceAgent(r.value);
    // Disabling revokes the agent's tokens; refresh the all-tokens view.
    if (patch.disabled === true && showAll) setTokensAttempt((n) => n + 1);
  }

  // ---- personal tokens ----
  const [showAll, setShowAll] = useState(false);
  const allTokens = owner && showAll;
  const [tokens, setTokens] = useState<Load<TokenJson[]>>({ status: "loading" });
  const [tokensAttempt, setTokensAttempt] = useState(0);

  useEffect(() => {
    if (!ready) return;
    let live = true;
    setTokens({ status: "loading" });
    void listTokens(request, allTokens).then((r) => {
      if (!live) return;
      setTokens(r.ok ? { status: "ready", value: r.value } : { status: "error", text: r.text });
    });
    return () => {
      live = false;
    };
  }, [request, ready, allTokens, tokensAttempt]);

  const [tokenName, setTokenName] = useState("");
  const [tokenTtl, setTokenTtl] = useState("");
  const [creatingToken, setCreatingToken] = useState(false);
  const [tokenError, setTokenError] = useState<string | null>(null);
  const [tokenSecret, setTokenSecret] = useState<{ name: string; rawToken: string } | null>(null);

  async function onCreateToken(e: FormEvent): Promise<void> {
    e.preventDefault();
    const name = tokenName.trim();
    if (name === "" || creatingToken) return;
    const ttl = parseTtl(tokenTtl);
    if (ttl === "invalid") {
      setTokenError("Expires after must be a whole number of days, 1 or more, or left blank.");
      return;
    }
    setCreatingToken(true);
    setTokenError(null);
    const r = await createToken(request, ttl === null ? { name } : { name, ttlDays: ttl });
    setCreatingToken(false);
    if (!r.ok) {
      setTokenError(r.text);
      return;
    }
    setTokenSecret({ name: r.value.token.name, rawToken: r.value.rawToken });
    setTokenName("");
    setTokenTtl("");
    const row = r.value.token;
    setTokens((prev) => (prev.status === "ready" ? { status: "ready", value: [row, ...prev.value.filter((t) => t.id !== row.id)] } : prev));
  }

  const [revoking, setRevoking] = useState<string | null>(null);
  const [revokeError, setRevokeError] = useState<{ id: string; text: string } | null>(null);

  async function onRevoke(token: TokenJson): Promise<void> {
    setRevoking(token.id);
    setRevokeError(null);
    const r = await revokeToken(request, token.id);
    setRevoking(null);
    if (!r.ok) {
      setRevokeError({ id: token.id, text: r.text });
      return;
    }
    setTokens((prev) => (prev.status === "ready" ? { status: "ready", value: prev.value.filter((t) => t.id !== token.id) } : prev));
  }

  const agentNames = new Map<string, string>(agents.status === "ready" ? agents.value.map((a) => [a.id, a.name]) : []);
  function ownerOf(t: TokenJson): string {
    if (t.agentId !== null) return agentNames.get(t.agentId) ?? t.agentId;
    if (t.memberId !== null) {
      if (caller.status === "ready" && t.memberId === caller.memberId && caller.displayName !== "") return caller.displayName;
      return memberNames.get(t.memberId) ?? t.memberId;
    }
    return "";
  }

  // ---- render ----

  const header = (
    <div>
      <h2 className="text-[15px] font-semibold text-zinc-900">Agents</h2>
      <p className="mt-1 text-[12px] text-zinc-600">
        Agents reach this server's documents through its MCP endpoint (<code>/mcp</code>) with a token. Each agent has a role.
      </p>
      <ul className="mt-2 text-[12px] text-zinc-600" data-dm-agent-role-legend="true">
        <li>
          <span className="font-medium text-zinc-800">Reader</span>: reads.
        </li>
        <li>
          <span className="font-medium text-zinc-800">Reviewer</span>: reads, comments and suggests.
        </li>
        <li>
          <span className="font-medium text-zinc-800">Collaborator</span>: reads and edits like an editor.
        </li>
      </ul>
    </div>
  );

  if (caller.status === "loading") {
    return (
      <section className="flex flex-col gap-4" data-dm-settings-agents="true">
        {header}
        <p className="text-[12px] text-zinc-500">Loading…</p>
      </section>
    );
  }

  const visibleTokens =
    tokens.status === "ready" ? tokens.value.filter((t) => t.revokedAt === null && (allTokens || t.kind === "pat")) : [];

  return (
    <section className="flex flex-col gap-6" data-dm-settings-agents="true">
      {header}

      {owner ? (
        <div className="flex flex-col gap-2">
          <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => void onAddAgent(e)} aria-label="Add agent">
            <div>
              <label htmlFor="dm-agent-new-name" className={LABEL}>
                Name
              </label>
              <input
                id="dm-agent-new-name"
                className={`mt-1 ${FIELD}`}
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                autoComplete="off"
              />
            </div>
            <div>
              <label htmlFor="dm-agent-new-role" className={LABEL}>
                Role
              </label>
              <select
                id="dm-agent-new-role"
                className={`mt-1 ${FIELD}`}
                value={newRole}
                onChange={(e) => {
                  if (isAgentRole(e.target.value)) setNewRole(e.target.value);
                }}
              >
                {AGENT_ROLES.map((r) => (
                  <option key={r.value} value={r.value}>
                    {r.label}
                  </option>
                ))}
              </select>
            </div>
            <button type="submit" className={PRIMARY} disabled={adding || newName.trim() === ""}>
              Add agent
            </button>
          </form>
          {addError !== null ? (
            <p role="alert" className={ERROR}>
              {addError}
            </p>
          ) : null}
          {agentSecret !== null ? (
            <div className="flex flex-col gap-2 rounded border border-amber-300 bg-amber-50 p-3" data-dm-agent-secret="true">
              <OnceWarning />
              <label htmlFor="dm-agent-secret-token" className={LABEL}>
                Token for {agentSecret.name}
              </label>
              <div className="flex items-center gap-2">
                <input id="dm-agent-secret-token" readOnly className={`flex-1 font-mono ${FIELD}`} value={agentSecret.token} />
                <CopyButton text={agentSecret.token} label="Copy token" />
              </div>
              <p className="text-[12px] text-zinc-700">Connect Claude Code:</p>
              <pre className="whitespace-pre-wrap break-all rounded bg-white p-2 font-mono text-[11px] text-zinc-800" data-dm-agent-mcp-command="true">
                {agentSecret.mcpCommand}
              </pre>
              <div className="flex gap-2">
                <CopyButton text={agentSecret.mcpCommand} label="Copy command" />
                <button type="button" className={BUTTON} onClick={() => setAgentSecret(null)}>
                  Done
                </button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      <div>
        {agents.status === "loading" ? <p className="text-[12px] text-zinc-500">Loading…</p> : null}
        {agents.status === "error" ? (
          <div className="flex items-center gap-2">
            <p role="alert" className={ERROR}>
              {agents.text}
            </p>
            <button type="button" className={BUTTON} onClick={() => setAgentsAttempt((n) => n + 1)}>
              Try again
            </button>
          </div>
        ) : null}
        {agents.status === "ready" && agents.value.length === 0 ? (
          <p className="text-[12px] text-zinc-500">No agents yet.</p>
        ) : null}
        {agents.status === "ready" && agents.value.length > 0 ? (
          <ul className="divide-y divide-zinc-100 rounded border border-zinc-200" aria-label="Agents">
            {agents.value.map((a) => {
              const worksFor = a.worksFor !== null ? memberNames.get(a.worksFor) : undefined;
              const pending = rowPending === a.id;
              return (
                <li key={a.id} className="flex flex-wrap items-center gap-3 px-3 py-2 text-[12px]" data-dm-agent-row={a.id}>
                  <div className="min-w-[10rem] flex-1">
                    <div className="font-medium text-zinc-900">
                      {a.name}
                      {a.disabled ? (
                        <span className="ml-2 rounded bg-zinc-100 px-1.5 py-0.5 text-[11px] font-medium text-zinc-600">Disabled</span>
                      ) : null}
                    </div>
                    <div className="text-[11px] text-zinc-500">
                      {owner ? null : <span>{roleLabel(a.role)} · </span>}
                      Added {dateText(a.createdAt)}
                      {worksFor !== undefined ? <span> · Works for {worksFor}</span> : null}
                    </div>
                  </div>
                  {owner ? (
                    <div className="flex items-center gap-2">
                      <label htmlFor={`dm-agent-role-${a.id}`} className="sr-only">
                        Role for {a.name}
                      </label>
                      <select
                        id={`dm-agent-role-${a.id}`}
                        className={FIELD}
                        value={a.role}
                        disabled={pending}
                        onChange={(e) => {
                          if (isAgentRole(e.target.value) && e.target.value !== a.role) void patchAgent(a, { role: e.target.value });
                        }}
                      >
                        {isAgentRole(a.role) ? null : <option value={a.role}>{a.role}</option>}
                        {AGENT_ROLES.map((r) => (
                          <option key={r.value} value={r.value}>
                            {r.label}
                          </option>
                        ))}
                      </select>
                      {/* Disabling is final: the server revokes every token the
                          agent holds and no route mints it a new one, so an
                          "Enable" would show an active agent that can never
                          sign in and still holds its name. Add a new agent. */}
                      {a.disabled ? null : confirmDisable === a.id ? (
                        <span className="flex items-center gap-2" role="group" aria-label={`Confirm disabling ${a.name}`}>
                          <span className="text-zinc-700">Disable {a.name}? Its tokens stop working, and it can't be turned back on.</span>
                          <button type="button" className={PRIMARY} disabled={pending} onClick={() => void patchAgent(a, { disabled: true })}>
                            Disable
                          </button>
                          <button type="button" className={BUTTON} disabled={pending} onClick={() => setConfirmDisable(null)}>
                            Cancel
                          </button>
                        </span>
                      ) : (
                        <button type="button" className={BUTTON} disabled={pending} onClick={() => setConfirmDisable(a.id)}>
                          Disable
                        </button>
                      )}
                    </div>
                  ) : null}
                  {rowError !== null && rowError.id === a.id ? (
                    <p role="alert" className={`w-full ${ERROR}`}>
                      {rowError.text}
                    </p>
                  ) : null}
                </li>
              );
            })}
          </ul>
        ) : null}
      </div>

      {ready ? (
        <div className="flex flex-col gap-2" data-dm-personal-tokens="true">
          <h3 className="text-[13px] font-semibold text-zinc-900">Your personal tokens</h3>
          <p className="text-[12px] text-zinc-600">
            For the <code>draftmesh</code> command-line tool and scripts. A token acts as you.
          </p>

          <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => void onCreateToken(e)} aria-label="Create token" noValidate>
            <div>
              <label htmlFor="dm-token-new-name" className={LABEL}>
                Token name
              </label>
              <input
                id="dm-token-new-name"
                className={`mt-1 ${FIELD}`}
                value={tokenName}
                onChange={(e) => setTokenName(e.target.value)}
                autoComplete="off"
              />
            </div>
            <div>
              <label htmlFor="dm-token-new-ttl" className={LABEL}>
                Expires after (days)
              </label>
              <input
                id="dm-token-new-ttl"
                type="number"
                min={1}
                step={1}
                inputMode="numeric"
                className={`mt-1 w-28 ${FIELD}`}
                value={tokenTtl}
                onChange={(e) => setTokenTtl(e.target.value)}
              />
            </div>
            <button type="submit" className={PRIMARY} disabled={creatingToken || tokenName.trim() === ""}>
              Create token
            </button>
          </form>
          {tokenError !== null ? (
            <p role="alert" className={ERROR}>
              {tokenError}
            </p>
          ) : null}
          {tokenSecret !== null ? (
            <div className="flex flex-col gap-2 rounded border border-amber-300 bg-amber-50 p-3" data-dm-token-secret="true">
              <OnceWarning />
              <label htmlFor="dm-token-secret" className={LABEL}>
                Token {tokenSecret.name}
              </label>
              <div className="flex items-center gap-2">
                <input id="dm-token-secret" readOnly className={`flex-1 font-mono ${FIELD}`} value={tokenSecret.rawToken} />
                <CopyButton text={tokenSecret.rawToken} label="Copy token" />
                <button type="button" className={BUTTON} onClick={() => setTokenSecret(null)}>
                  Done
                </button>
              </div>
            </div>
          ) : null}

          {owner ? (
            <label className="flex items-center gap-2 text-[12px] text-zinc-700">
              <input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} />
              Show all tokens on this server
            </label>
          ) : null}

          {tokens.status === "loading" ? <p className="text-[12px] text-zinc-500">Loading…</p> : null}
          {tokens.status === "error" ? (
            <div className="flex items-center gap-2">
              <p role="alert" className={ERROR}>
                {tokens.text}
              </p>
              <button type="button" className={BUTTON} onClick={() => setTokensAttempt((n) => n + 1)}>
                Try again
              </button>
            </div>
          ) : null}
          {tokens.status === "ready" && visibleTokens.length === 0 ? (
            <p className="text-[12px] text-zinc-500">No tokens yet.</p>
          ) : null}
          {tokens.status === "ready" && visibleTokens.length > 0 ? (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-[12px]" aria-label="Tokens">
                <thead className="text-[11px] text-zinc-500">
                  <tr>
                    <th className="px-2 py-1 font-medium">Name</th>
                    {allTokens ? <th className="px-2 py-1 font-medium">Owner</th> : null}
                    <th className="px-2 py-1 font-medium">Token</th>
                    <th className="px-2 py-1 font-medium">Created</th>
                    <th className="px-2 py-1 font-medium">Expires</th>
                    <th className="px-2 py-1 font-medium">Last used</th>
                    <th className="px-2 py-1 font-medium">
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {visibleTokens.map((t) => (
                    <tr key={t.id} className="border-t border-zinc-100" data-dm-token-row={t.id}>
                      <td className="px-2 py-1 text-zinc-900">{t.name}</td>
                      {allTokens ? <td className="px-2 py-1 text-zinc-700">{ownerOf(t)}</td> : null}
                      <td className="px-2 py-1 font-mono text-zinc-700">{t.prefix}…</td>
                      <td className="px-2 py-1 text-zinc-700">{dateText(t.createdAt)}</td>
                      <td className="px-2 py-1 text-zinc-700">{dateText(t.expiresAt)}</td>
                      <td className="px-2 py-1 text-zinc-700">{dateText(t.lastUsedAt)}</td>
                      <td className="px-2 py-1">
                        <button
                          type="button"
                          className={BUTTON}
                          disabled={revoking === t.id}
                          aria-label={`Revoke ${t.name}`}
                          onClick={() => void onRevoke(t)}
                        >
                          Revoke
                        </button>
                        {revokeError !== null && revokeError.id === t.id ? (
                          <span role="alert" className={`ml-2 ${ERROR}`}>
                            {revokeError.text}
                          </span>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
