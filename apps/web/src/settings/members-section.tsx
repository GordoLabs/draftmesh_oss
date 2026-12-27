import { useCallback, useEffect, useRef, useState, type JSX } from "react";
import type { DaemonRequest } from "../connection/connection-store";
import { DirectoryBlock } from "./directory-block";
import { reloadInstanceCaller, type InstanceCaller, type InstanceRole } from "./instance-caller";
import {
  approveRegistration,
  createInvite,
  declineRegistration,
  isPendingInvite,
  listInvites,
  listMembers,
  listRegistrations,
  revokeInvite,
  updateMember,
  type InviteJson,
  type InviteRole,
  type MemberJson,
  type RegistrationJson,
  type Registrations,
} from "./members-api";

/**
 * Settings → Members: who can sign in to this server and what their role lets
 * them do. Owners change roles, disable and re-enable members, decide requests
 * to join, mint invite links, and connect the company's directory; everyone else reads the same list with no controls. The
 * server is the authority on every refusal; its words are shown beside the
 * row or form they belong to.
 */
export interface MembersSectionProps {
  request: DaemonRequest;
  caller: InstanceCaller;
}

const ROLE_OPTIONS: readonly InstanceRole[] = ["owner", "editor", "commenter"];

function roleLabel(role: string): string {
  switch (role) {
    case "owner":
      return "Owner";
    case "editor":
      return "Editor";
    case "commenter":
      return "Commenter";
    default:
      return role;
  }
}

function isInstanceRole(role: string): role is InstanceRole {
  return (ROLE_OPTIONS as readonly string[]).includes(role);
}

function memberName(m: MemberJson): string {
  return m.displayName !== "" ? m.displayName : (m.email ?? m.id);
}

function formatDate(ms: number): string {
  return new Date(ms).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

type ListState = { status: "loading" } | { status: "error"; text: string } | { status: "ready"; members: MemberJson[] };
type InvitesState = { status: "loading" } | { status: "error"; text: string } | { status: "ready"; invites: InviteJson[] };

const BUTTON =
  "rounded-md border border-[#b9bdbe] bg-white px-2.5 py-1 text-[12px] font-medium text-[#2f3f4b] hover:bg-[#ece9e1] focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:opacity-50";
const SELECT =
  "rounded-md border border-[#b9bdbe] bg-white px-2 py-1 text-[12px] text-[#172632] focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:opacity-50";
const TAG = "rounded-[10px] bg-[#ece9e1] px-2 py-0.5 text-[11px] font-semibold text-[#4b5a65]";

export function MembersSection(props: MembersSectionProps): JSX.Element {
  const { request, caller } = props;
  const authMode = caller.status === "loading" ? null : caller.authMode;
  const ownerSelf = caller.status === "ready" && caller.role === "owner" ? caller.memberId : null;
  const selfId = caller.status === "ready" ? caller.memberId : null;
  const showInvites = ownerSelf !== null && authMode === "session";

  const [list, setList] = useState<ListState>({ status: "loading" });
  const listRef = useRef(list);
  listRef.current = list;
  const [loadKey, setLoadKey] = useState(0);
  const [rowError, setRowError] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [confirmDisable, setConfirmDisable] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setList({ status: "loading" });
    void listMembers(request).then((r) => {
      if (!live) return;
      setList(r.ok ? { status: "ready", members: r.value } : { status: "error", text: r.text });
    });
    return () => {
      live = false;
    };
  }, [request, loadKey]);

  const patchMember = useCallback(
    async (id: string, patch: { role?: InstanceRole; disabled?: boolean }) => {
      setBusy((b) => ({ ...b, [id]: true }));
      const r = await updateMember(request, id, patch);
      setBusy((b) => ({ ...b, [id]: false }));
      if (r.ok) {
        setList((l) =>
          l.status === "ready" ? { status: "ready", members: l.members.map((m) => (m.id === id ? r.value : m)) } : l,
        );
        setRowError((e) => {
          const next = { ...e };
          delete next[id];
          return next;
        });
        reloadInstanceCaller();
      } else {
        setRowError((e) => ({ ...e, [id]: r.text }));
      }
    },
    [request],
  );

  const members = list.status === "ready" ? [...list.members].sort((a, b) => a.createdAt - b.createdAt) : [];

  return (
    <div className="flex flex-col gap-6" data-dm-settings-members="true">
      <div className="flex flex-col gap-2">
        <h3 className="text-[16px] font-bold text-[#172632]">Members</h3>
        {authMode === "none" ? (
          <p className="text-[13px] leading-relaxed text-[#40505d]">
            This server has no sign-in: anyone who can open it is the local owner. To give people their own accounts
            and roles, set <code>auth.provider: builtin</code> in <code>draftmesh.config.yml</code> and restart the
            server.
          </p>
        ) : authMode === "session" ? (
          <p className="text-[13px] leading-relaxed text-[#40505d]">
            People who can sign in to this server, and what their role lets them do.
          </p>
        ) : null}
        <ul aria-label="Roles" className="flex flex-col gap-0.5 text-[12px] text-[#5a6874]">
          <li>
            <strong className="text-[#172632]">Owner</strong>: everything, including members, agents, policy and
            storage.
          </li>
          <li>
            <strong className="text-[#172632]">Editor</strong>: edits documents and exports workspaces.
          </li>
          <li>
            <strong className="text-[#172632]">Commenter</strong>: reads and comments.
          </li>
        </ul>
      </div>

      {list.status === "loading" ? (
        <p className="text-[13px] text-[#5a6874]">Loading members…</p>
      ) : list.status === "error" ? (
        <div role="alert" className="flex items-center gap-3 text-[13px] text-[#9b2c2c]">
          <span>{list.text}</span>
          <button type="button" className={BUTTON} onClick={() => setLoadKey((k) => k + 1)}>
            Try again
          </button>
        </div>
      ) : (
        <ul aria-label="Members" className="flex flex-col divide-y divide-[#e4e5e2] rounded-lg border border-[#d9dcd9] bg-white">
          {members.map((m) => {
            const isSelf = m.id === selfId;
            const controls = ownerSelf !== null && !isSelf;
            const name = memberName(m);
            const rowBusy = busy[m.id] === true;
            return (
              <li key={m.id} data-dm-member-row={m.id} className="flex flex-col gap-2 px-4 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <div className="flex min-w-0 flex-1 flex-col">
                    <span className="flex flex-wrap items-center gap-2 text-[13px] font-semibold text-[#172632]">
                      <span className="break-words">{name}</span>
                      {isSelf ? <span className={TAG}>You</span> : null}
                      {m.disabled ? <span className={TAG}>Disabled</span> : null}
                    </span>
                    {m.email !== null ? <span className="break-all text-[12px] text-[#5a6874]">{m.email}</span> : null}
                  </div>
                  {controls ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <select
                        aria-label={`Role for ${name}`}
                        className={SELECT}
                        value={m.role}
                        disabled={rowBusy}
                        onChange={(e) => {
                          const next = e.target.value;
                          if (isInstanceRole(next) && next !== m.role) void patchMember(m.id, { role: next });
                        }}
                      >
                        {isInstanceRole(m.role) ? null : (
                          <option value={m.role} disabled>
                            {m.role}
                          </option>
                        )}
                        {ROLE_OPTIONS.map((r) => (
                          <option key={r} value={r}>
                            {roleLabel(r)}
                          </option>
                        ))}
                      </select>
                      {m.disabled ? (
                        <button
                          type="button"
                          className={BUTTON}
                          disabled={rowBusy}
                          onClick={() => void patchMember(m.id, { disabled: false })}
                        >
                          Enable
                        </button>
                      ) : (
                        <button
                          type="button"
                          className={BUTTON}
                          disabled={rowBusy || confirmDisable === m.id}
                          onClick={() => setConfirmDisable(m.id)}
                        >
                          Disable
                        </button>
                      )}
                    </div>
                  ) : (
                    <span className="text-[12px] text-[#40505d]">{roleLabel(m.role)}</span>
                  )}
                </div>
                {controls && confirmDisable === m.id && !m.disabled ? (
                  <div role="group" aria-label={`Confirm disabling ${name}`} className="flex flex-wrap items-center gap-2 rounded-md bg-[#fbf3e6] px-3 py-2 text-[12px] text-[#172632]">
                    <span className="min-w-0 flex-1">
                      Disable {name}? They are signed out and their personal tokens stop working.
                    </span>
                    <button
                      type="button"
                      className={BUTTON}
                      disabled={rowBusy}
                      onClick={() => {
                        setConfirmDisable(null);
                        void patchMember(m.id, { disabled: true });
                      }}
                    >
                      Yes, disable
                    </button>
                    <button type="button" className={BUTTON} onClick={() => setConfirmDisable(null)}>
                      Cancel
                    </button>
                  </div>
                ) : null}
                {rowError[m.id] !== undefined ? (
                  <p role="alert" className="text-[12px] text-[#9b2c2c]">
                    {rowError[m.id]}
                  </p>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}

      {showInvites ? (
        <RequestsBlock
          request={request}
          onApproved={(m) => {
            // The latest list, not the one from when Approve was clicked: other changes may have landed since.
            if (listRef.current.status === "ready") {
              setList((l) =>
                l.status === "ready" ? { status: "ready", members: [...l.members.filter((x) => x.id !== m.id), m] } : l,
              );
            } else {
              // A list still on its way may have been read before the approval: ask again.
              setLoadKey((k) => k + 1);
            }
          }}
          onStale={() => setLoadKey((k) => k + 1)}
        />
      ) : null}
      {showInvites ? <InvitesBlock request={request} /> : null}
      {showInvites ? <DirectoryBlock request={request} buttonClass={BUTTON} selectClass={SELECT} /> : null}
    </div>
  );
}

type RequestsState = { status: "loading" } | { status: "error"; text: string } | { status: "ready"; value: Registrations };

/** People asking to join. Hidden when the server takes no requests and none are waiting. */
function RequestsBlock(props: {
  request: DaemonRequest;
  onApproved: (member: MemberJson) => void;
  /** Another owner decided a request first, so the members list may be out of date too. */
  onStale: () => void;
}): JSX.Element | null {
  const { request, onApproved, onStale } = props;
  const [notice, setNotice] = useState<string | null>(null);
  const [state, setState] = useState<RequestsState>({ status: "loading" });
  const [loadKey, setLoadKey] = useState(0);
  const [roles, setRoles] = useState<Record<string, InviteRole>>({});
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [rowError, setRowError] = useState<Record<string, string>>({});

  useEffect(() => {
    let live = true;
    setState({ status: "loading" });
    void listRegistrations(request).then((r) => {
      if (!live) return;
      setState(r.ok ? { status: "ready", value: r.value } : { status: "error", text: r.text });
    });
    return () => {
      live = false;
    };
  }, [request, loadKey]);

  async function decide(row: RegistrationJson, approve: boolean): Promise<void> {
    setBusy((b) => ({ ...b, [row.id]: true }));
    setNotice(null);
    const r = approve
      ? await approveRegistration(request, row.id, roles[row.id] ?? "commenter")
      : await declineRegistration(request, row.id);
    setBusy((b) => ({ ...b, [row.id]: false }));
    if (!r.ok && r.status !== 404) {
      setRowError((e) => ({ ...e, [row.id]: r.text }));
      return;
    }
    setState((s) =>
      s.status === "ready"
        ? { status: "ready", value: { ...s.value, registrations: s.value.registrations.filter((x) => x.id !== row.id) } }
        : s,
    );
    if (!r.ok) {
      setNotice(`The request with code ${row.code} is gone: another owner decided it, or it expired.`);
      onStale();
      return;
    }
    if (r.value === true) return;
    onApproved(r.value);
    // Approving also deletes any other request for the same email.
    const email = row.email;
    setState((s) =>
      s.status === "ready"
        ? { status: "ready", value: { ...s.value, registrations: s.value.registrations.filter((x) => x.email !== email) } }
        : s,
    );
  }

  if (state.status === "loading") return null;
  if (state.status === "ready" && !state.value.enabled && state.value.registrations.length === 0 && notice === null) return null;

  return (
    <div className="flex flex-col gap-3" data-dm-settings-requests="true">
      <h4 className="text-[14px] font-bold text-[#172632]">Requests to join</h4>
      {state.status === "error" ? (
        <div role="alert" className="flex items-center gap-3 text-[13px] text-[#9b2c2c]">
          <span>{state.text}</span>
          <button type="button" className={BUTTON} onClick={() => setLoadKey((k) => k + 1)}>
            Try again
          </button>
        </div>
      ) : (
        <>
          <p className="text-[12px] text-[#5a6874]">
            {state.value.enabled
              ? "People can ask to join this server. Nobody gets in until you approve them. Each person was shown a code: ask them for it, and approve only the request with the same code."
              : "This server no longer takes new requests. These were sent before that. Ask each person for their code, and approve only the request with the same code."}
          </p>
          {notice !== null ? (
            <p role="status" className="text-[12px] text-[#40505d]">
              {notice}
            </p>
          ) : null}
          {state.value.registrations.length === 0 ? (
            <p className="text-[13px] text-[#5a6874]">No requests waiting.</p>
          ) : (
            <ul aria-label="Requests to join" className="flex flex-col divide-y divide-[#e4e5e2] rounded-lg border border-[#d9dcd9] bg-white">
              {state.value.registrations.map((r) => {
                const name = r.displayName !== "" ? r.displayName : r.email;
                const rowBusy = busy[r.id] === true;
                // Names and emails can repeat; the code tells two requests apart.
                const label = `${name}, code ${r.code}`;
                return (
                  <li key={r.id} data-dm-request-row={r.id} className="flex flex-col gap-1 px-4 py-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <div className="flex min-w-0 flex-1 flex-col">
                        <span className="break-words text-[13px] font-semibold text-[#172632]">{name}</span>
                        <span className="break-all text-[12px] text-[#5a6874]">{r.email}</span>
                        <span className="text-[12px] text-[#5a6874]">Asked {formatDate(r.createdAt)}</span>
                        <span className="text-[12px] text-[#172632]">
                          Code <strong className="font-mono">{r.code}</strong>
                        </span>
                      </div>
                      <select
                        aria-label={`Role for ${label}`}
                        className={SELECT}
                        value={roles[r.id] ?? "commenter"}
                        disabled={rowBusy}
                        onChange={(e) => {
                          const next: InviteRole = e.target.value === "editor" ? "editor" : "commenter";
                          setRoles((s) => ({ ...s, [r.id]: next }));
                        }}
                      >
                        <option value="commenter">Commenter</option>
                        <option value="editor">Editor</option>
                      </select>
                      <button type="button" className={BUTTON} aria-label={`Approve ${label}`} disabled={rowBusy} onClick={() => void decide(r, true)}>
                        Approve
                      </button>
                      <button type="button" className={BUTTON} aria-label={`Decline ${label}`} disabled={rowBusy} onClick={() => void decide(r, false)}>
                        Decline
                      </button>
                    </div>
                    {r.emailVerified ? null : (
                      <p className="text-[12px] text-[#7a4b00]">
                        Email not verified: anyone could have typed it. Check the code with this person first.
                      </p>
                    )}
                    {rowError[r.id] !== undefined ? (
                      <p role="alert" className="text-[12px] text-[#9b2c2c]">
                        {rowError[r.id]}
                      </p>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
    </div>
  );
}

function InvitesBlock(props: { request: DaemonRequest }): JSX.Element {
  const { request } = props;
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<InviteRole>("editor");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  // Shown once, held only here: never stored, never put in the address bar.
  const [createdUrl, setCreatedUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const urlRef = useRef<HTMLInputElement>(null);

  const [invites, setInvites] = useState<InvitesState>({ status: "loading" });
  const [invitesKey, setInvitesKey] = useState(0);
  const [revokeError, setRevokeError] = useState<Record<string, string>>({});
  const [revoking, setRevoking] = useState<Record<string, boolean>>({});

  useEffect(() => {
    let live = true;
    setInvites({ status: "loading" });
    void listInvites(request).then((r) => {
      if (!live) return;
      setInvites(r.ok ? { status: "ready", invites: r.value } : { status: "error", text: r.text });
    });
    return () => {
      live = false;
    };
  }, [request, invitesKey]);

  async function submit(): Promise<void> {
    setCreating(true);
    setCreateError(null);
    setCreatedUrl(null);
    setCopied(false);
    const r = await createInvite(request, { email, role });
    setCreating(false);
    if (!r.ok) {
      setCreateError(r.text);
      return;
    }
    setCreatedUrl(r.value.url);
    setEmail("");
    const created = r.value.invite;
    setInvites((s) =>
      s.status === "ready" ? { status: "ready", invites: [...s.invites.filter((i) => i.id !== created.id), created] } : s,
    );
  }

  async function copy(): Promise<void> {
    if (createdUrl === null) return;
    try {
      const clip = typeof navigator === "undefined" ? undefined : navigator.clipboard;
      if (clip === undefined || typeof clip.writeText !== "function") throw new Error("no clipboard");
      await clip.writeText(createdUrl);
      setCopied(true);
    } catch {
      urlRef.current?.focus();
      urlRef.current?.select();
    }
  }

  async function revoke(id: string): Promise<void> {
    setRevoking((s) => ({ ...s, [id]: true }));
    const r = await revokeInvite(request, id);
    setRevoking((s) => ({ ...s, [id]: false }));
    if (r.ok) {
      setInvites((s) => (s.status === "ready" ? { status: "ready", invites: s.invites.filter((i) => i.id !== id) } : s));
      setRevokeError((e) => {
        const next = { ...e };
        delete next[id];
        return next;
      });
    } else {
      setRevokeError((e) => ({ ...e, [id]: r.text }));
    }
  }

  const now = Date.now();
  const pending =
    invites.status === "ready"
      ? invites.invites.filter((i) => isPendingInvite(i, now)).sort((a, b) => a.createdAt - b.createdAt)
      : [];

  return (
    <div className="flex flex-col gap-3" data-dm-settings-invites="true">
      <h4 className="text-[14px] font-bold text-[#172632]">Invite someone</h4>
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (!creating) void submit();
        }}
      >
        <label className="flex min-w-[200px] flex-1 flex-col gap-1 text-[12px] text-[#40505d]">
          Email (optional)
          <input
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className="rounded-md border border-[#b9bdbe] bg-white px-2 py-1 text-[13px] text-[#172632] focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
          />
        </label>
        <label className="flex flex-col gap-1 text-[12px] text-[#40505d]">
          Role
          <select className={SELECT} value={role} onChange={(e) => setRole(e.target.value === "commenter" ? "commenter" : "editor")}>
            <option value="editor">Editor</option>
            <option value="commenter">Commenter</option>
          </select>
        </label>
        <button type="submit" className={BUTTON} disabled={creating}>
          Create invite link
        </button>
      </form>
      {createError !== null ? (
        <p role="alert" className="text-[12px] text-[#9b2c2c]">
          {createError}
        </p>
      ) : null}
      {createdUrl !== null ? (
        <div className="flex flex-col gap-1 rounded-md border border-[#d9dcd9] bg-white px-3 py-2">
          <div className="flex items-center gap-2">
            <input
              ref={urlRef}
              readOnly
              aria-label="Invite link"
              value={createdUrl}
              onFocus={(e) => e.currentTarget.select()}
              className="min-w-0 flex-1 rounded-md border border-[#b9bdbe] bg-[#f5f3ed] px-2 py-1 font-mono text-[12px] text-[#172632]"
            />
            <button type="button" className={BUTTON} onClick={() => void copy()}>
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
          <p className="text-[12px] text-[#5a6874]">This link is shown once. Send it to the person you're inviting.</p>
        </div>
      ) : null}

      <h4 className="text-[14px] font-bold text-[#172632]">Pending invites</h4>
      {invites.status === "loading" ? (
        <p className="text-[13px] text-[#5a6874]">Loading invites…</p>
      ) : invites.status === "error" ? (
        <div role="alert" className="flex items-center gap-3 text-[13px] text-[#9b2c2c]">
          <span>{invites.text}</span>
          <button type="button" className={BUTTON} onClick={() => setInvitesKey((k) => k + 1)}>
            Try again
          </button>
        </div>
      ) : pending.length === 0 ? (
        <p className="text-[13px] text-[#5a6874]">No pending invites.</p>
      ) : (
        <ul aria-label="Pending invites" className="flex flex-col divide-y divide-[#e4e5e2] rounded-lg border border-[#d9dcd9] bg-white">
          {pending.map((i) => (
            <li key={i.id} data-dm-invite-row={i.id} className="flex flex-col gap-1 px-4 py-2">
              <div className="flex flex-wrap items-center gap-2 text-[13px]">
                <span className="min-w-0 flex-1 break-all text-[#172632]">{i.email ?? "Anyone with the link"}</span>
                <span className="text-[12px] text-[#40505d]">{roleLabel(i.role)}</span>
                <span className="text-[12px] text-[#5a6874]">Expires {formatDate(i.expiresAt)}</span>
                <button type="button" className={BUTTON} disabled={revoking[i.id] === true} onClick={() => void revoke(i.id)}>
                  Revoke
                </button>
              </div>
              {revokeError[i.id] !== undefined ? (
                <p role="alert" className="text-[12px] text-[#9b2c2c]">
                  {revokeError[i.id]}
                </p>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
