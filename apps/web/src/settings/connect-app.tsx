// Settings → Agents → "Connect an AI tool".
//
// A person picks their tool, follows steps inside that tool, and approves the
// connection in the browser: the server's address is all they carry over. It
// also lists the apps connected this way, with Disconnect.
//
// The steps name other products' menus, which change. Each links to the page
// or app they start from, and docs/agents.md says when they were checked.

import { useEffect, useState, type JSX, type ReactNode } from "react";
import type { DaemonRequest } from "../connection/connection-store";
import { isOwner, type InstanceCaller } from "./instance-caller";
import { disconnectApp, listConnections, type ConnectionJson, type ConnectionsJson } from "./agents-api";
import { BUTTON, CopyButton, ERROR, FIELD, LABEL, dateText } from "./agents-ui";

const LINK = "font-medium text-blue-700 underline hover:text-blue-900";

type ToolId = "claude" | "chatgpt" | "cursor" | "vscode" | "claude-code" | "other";

interface Tool {
  id: ToolId;
  label: string;
  /** The tool's own servers make the calls, so the address must be reachable from the internet. */
  fromInternet: boolean;
  /** `approve` is the step where the person says yes in the browser. */
  steps: (mcpUrl: string, approve: string) => ReactNode[];
}

/** A link that opens Cursor with this server filled in. */
export function cursorInstallLink(mcpUrl: string): string {
  return `cursor://anysphere.cursor-deeplink/mcp/install?name=draftmesh&config=${encodeURIComponent(btoa(JSON.stringify({ url: mcpUrl })))}`;
}

/** A link that opens VS Code with this server filled in. */
export function vscodeInstallLink(mcpUrl: string): string {
  return `vscode:mcp/install?${encodeURIComponent(JSON.stringify({ name: "draftmesh", type: "http", url: mcpUrl }))}`;
}

/** Whether a hosted service could reach the address: https on the usual port, at a public-looking name. */
export function reachableFromInternet(mcpUrl: string): boolean {
  let u: URL;
  try {
    u = new URL(mcpUrl);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.port !== "") return false;
  const host = u.hostname;
  if (!host.includes(".") || /\.(local|localhost|internal|lan|home|test)$/.test(host)) return false;
  return !/^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host);
}

function External({ href, children }: { href: string; children: ReactNode }): JSX.Element {
  return (
    <a className={LINK} href={href} target="_blank" rel="noreferrer">
      {children}
    </a>
  );
}

const APPROVE = {
  draftmesh: "Your browser opens DraftMesh. Check what is asking, then choose Approve.",
  provider: "Your browser opens your sign-in provider's page. Check what is asking, then allow it.",
} as const;

const TOOLS: readonly Tool[] = [
  {
    id: "claude",
    label: "Claude (web, desktop, phone)",
    fromInternet: true,
    steps: (_mcpUrl, approve) => [
      <>
        Open <External href="https://claude.ai/customize/connectors">Connectors in Claude</External>, choose <b>Add</b>, then{" "}
        <b>Add custom connector</b>.
      </>,
      <>
        Paste the server address, choose <b>Continue</b>, keep the <b>OAuth</b> sign-in and choose <b>Add</b>.
      </>,
      <>
        Choose <b>Connect</b> if Claude asks. {approve}
      </>,
      <>
        On a Team or Enterprise plan, an owner adds the connector first, in <b>Organization settings</b> → <b>Connectors</b>.
      </>,
    ],
  },
  {
    id: "chatgpt",
    label: "ChatGPT",
    fromInternet: true,
    steps: (_mcpUrl, approve) => [
      <>
        Open <External href="https://chatgpt.com/plugins">Plugins in ChatGPT</External>, choose the plus button, then{" "}
        <b>Add custom MCP server</b>. If it isn't there, your plan or workspace may not allow custom servers.
      </>,
      <>
        Enter a name, paste the server address as the <b>Server URL</b> and choose <b>OAuth</b>.
      </>,
      <>
        Accept ChatGPT's warning, choose <b>Create as a plugin</b>, then install it.
      </>,
      <>{approve}</>,
    ],
  },
  {
    id: "cursor",
    label: "Cursor",
    fromInternet: false,
    steps: (mcpUrl, approve) => [
      <>
        <a className={LINK} href={cursorInstallLink(mcpUrl)}>
          Add DraftMesh to Cursor
        </a>
        , and confirm in Cursor.
      </>,
      <>Sign in when Cursor asks. {approve}</>,
    ],
  },
  {
    id: "vscode",
    label: "VS Code",
    fromInternet: false,
    steps: (mcpUrl, approve) => [
      <>
        <a className={LINK} href={vscodeInstallLink(mcpUrl)}>
          Add DraftMesh to VS Code
        </a>
        , and confirm in VS Code. If nothing opens, run <b>MCP: Add Server</b> from the Command Palette, choose <b>HTTP</b> and paste the
        server address.
      </>,
      <>Allow the sign-in when VS Code asks. {approve}</>,
    ],
  },
  {
    id: "claude-code",
    label: "Claude Code (terminal)",
    fromInternet: false,
    steps: (mcpUrl, approve) => [
      <>
        Run <code className="break-all">claude mcp add --transport http draftmesh {mcpUrl}</code>
      </>,
      <>
        In Claude Code, enter <code>/mcp</code>, choose <b>draftmesh</b> and sign in. {approve}
      </>,
    ],
  },
  {
    id: "other",
    label: "Another tool",
    fromInternet: false,
    steps: (_mcpUrl, approve) => [
      <>Find where the tool adds a remote or custom MCP server (HTTP), and paste the server address.</>,
      <>Choose OAuth if it asks how to sign in. No client ID or secret is needed.</>,
      <>{approve}</>,
      <>If the tool only takes a token, ask an owner to add an agent below and use its token.</>,
    ],
  },
];

export interface ConnectAppProps {
  request: DaemonRequest;
  caller: InstanceCaller;
  memberNames: ReadonlyMap<string, string>;
}

export function ConnectApp({ request, caller, memberNames }: ConnectAppProps): JSX.Element {
  const owner = isOwner(caller);
  const [showAll, setShowAll] = useState(false);
  const all = owner && showAll;
  const [attempt, setAttempt] = useState(0);
  const [info, setInfo] = useState<ConnectionsJson | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [toolId, setToolId] = useState<ToolId>("claude");
  const [pending, setPending] = useState<string | null>(null);
  const [rowError, setRowError] = useState<{ id: string; text: string } | null>(null);

  useEffect(() => {
    let live = true;
    const load = (): void => {
      void listConnections(request, all).then((r) => {
        if (!live) return;
        setError(r.ok ? null : r.text);
        if (r.ok) setInfo(r.value);
      });
    };
    load();
    // The approval happens in another tab: show the new app on the way back.
    window.addEventListener("focus", load);
    return () => {
      live = false;
      window.removeEventListener("focus", load);
    };
  }, [request, all, attempt]);

  async function onDisconnect(app: ConnectionJson): Promise<void> {
    setPending(app.id);
    setRowError(null);
    const r = await disconnectApp(request, app.id);
    setPending(null);
    if (!r.ok) {
      setRowError({ id: app.id, text: r.text });
      return;
    }
    setInfo((prev) => (prev === null ? prev : { ...prev, connections: prev.connections.filter((c) => c.id !== app.id) }));
  }

  const tool = TOOLS.find((t) => t.id === toolId) ?? TOOLS[0]!;

  return (
    <div className="flex flex-col gap-3" data-dm-connect-app="true">
      <div>
        <h3 className="text-[13px] font-semibold text-zinc-900">Connect an AI tool</h3>
        <p className="mt-1 text-[12px] text-zinc-600">
          The tool works for you, with your role. What it writes is marked as its own, and where a person must decide, it has to ask you.
        </p>
      </div>

      {error !== null ? (
        <div className="flex items-center gap-2">
          <p role="alert" className={ERROR}>
            {error}
          </p>
          <button type="button" className={BUTTON} onClick={() => setAttempt((n) => n + 1)}>
            Try again
          </button>
        </div>
      ) : null}
      {info === null && error === null ? <p className="text-[12px] text-zinc-500">Loading…</p> : null}

      {info !== null && !info.oauth ? (
        <p className="text-[12px] text-zinc-700" data-dm-connect-unavailable="true">
          This server's sign-in provider can't approve AI tools in the browser, so tools need a token. An owner can add an agent below and
          use its token with the address <code className="break-all">{info.mcpUrl}</code>.
        </p>
      ) : null}

      {info !== null && info.oauth ? (
        <div className="flex flex-col gap-3 rounded border border-zinc-200 bg-white p-3">
          <div className="flex flex-wrap items-end gap-3">
            <div>
              <label htmlFor="dm-connect-tool" className={LABEL}>
                Your tool
              </label>
              <select
                id="dm-connect-tool"
                className={`mt-1 ${FIELD}`}
                value={tool.id}
                onChange={(e) => setToolId(TOOLS.find((t) => t.id === e.target.value)?.id ?? "claude")}
              >
                {TOOLS.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="min-w-[14rem] flex-1">
              <label htmlFor="dm-connect-url" className={LABEL}>
                Server address
              </label>
              <div className="mt-1 flex items-center gap-2">
                <input id="dm-connect-url" readOnly className={`min-w-0 flex-1 font-mono ${FIELD}`} value={info.mcpUrl} />
                <CopyButton text={info.mcpUrl} label="Copy server address" />
              </div>
            </div>
          </div>
          {tool.fromInternet && !reachableFromInternet(info.mcpUrl) ? (
            <p className="rounded border border-amber-300 bg-amber-50 p-2 text-[12px] text-zinc-800" data-dm-connect-unreachable="true">
              {tool.id === "claude" ? "Claude" : "ChatGPT"} connects from the internet, and this address looks like it only works on your
              computer or network. The server needs a public https address first. Tools that run on your computer, such as Cursor, can connect
              if they can open this address.
            </p>
          ) : null}
          <ol className="list-decimal space-y-1 pl-5 text-[12px] text-zinc-700" aria-label={`Steps for ${tool.label}`}>
            {tool.steps(info.mcpUrl, APPROVE[info.approvedBy]).map((step, i) => (
              <li key={`${tool.id}-${i}`}>{step}</li>
            ))}
          </ol>
        </div>
      ) : null}

      {info !== null && (info.oauth || info.connections.length > 0) ? (
        <div className="flex flex-col gap-2">
          <h4 className="text-[12px] font-semibold text-zinc-900">Connected apps</h4>
          {owner ? (
            <label className="flex items-center gap-2 text-[12px] text-zinc-700">
              <input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} />
              Show everyone's connected apps
            </label>
          ) : null}
          {info.approvedBy === "provider" ? (
            <p className="text-[12px] text-zinc-700" data-dm-connections-elsewhere="true">
              {info.oauth
                ? "Your sign-in provider approves apps for this server, so apps connected through it aren't listed here. To disconnect one, ask whoever manages that provider. "
                : null}
              {info.connections.length > 0
                ? `The apps below were connected before this server changed how people sign in, and no longer work.${info.oauth ? " Connect them again with the steps above." : ""}`
                : null}
            </p>
          ) : null}
          {info.connections.length === 0 ? (
            info.approvedBy === "provider" ? null : (
              <p className="text-[12px] text-zinc-500">No connected apps yet.</p>
            )
          ) : (
            <ul className="divide-y divide-zinc-100 rounded border border-zinc-200" aria-label="Connected apps">
              {info.connections.map((c) => (
                <li key={c.id} className="flex flex-wrap items-center gap-3 px-3 py-2 text-[12px]" data-dm-connection-row={c.id}>
                  <div className="min-w-[10rem] flex-1">
                    <div className="font-medium text-zinc-900">{c.name}</div>
                    <div className="text-[11px] text-zinc-500">
                      {all ? <span>For {memberNames.get(c.memberId) ?? c.memberId} · </span> : null}
                      {c.redirectHost} · Connected {dateText(c.createdAt)} · Last used {dateText(c.lastUsedAt).toLowerCase()}
                    </div>
                  </div>
                  <button
                    type="button"
                    className={BUTTON}
                    disabled={pending === c.id}
                    aria-label={`Disconnect ${c.name}`}
                    onClick={() => void onDisconnect(c)}
                  >
                    Disconnect
                  </button>
                  {rowError !== null && rowError.id === c.id ? (
                    <p role="alert" className={`w-full ${ERROR}`}>
                      {rowError.text}
                    </p>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </div>
  );
}
