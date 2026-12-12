// Demo content for `pnpm dev:web` (dev/dev-host.ts): three documents, written through the same /v1
// routes the web app uses, with a comment, a question and a suggestion so the margin has something to
// show. Pure over an injected fetch, so test/dev-seed.test.ts runs it without a server.
//
//   PUT  /v1/workspaces/{ws}/docs/{path}          {content, baseVersionId: ""}   creates a document
//   POST /v1/workspaces/{ws}/docs/{path}/markers  {baseVersionId, type, anchor: {quote, spliceByteOffset}, payload}
//
// The marker bodies copy src/workspaces/marker-op-store.ts (comment `payload.text`, question
// `payload.prompt`, suggestion `payload.op` + `replacement`). Each write answers `{versionId, …}`;
// the next marker uses that versionId as its base. `spliceByteOffset` (required on the wire) is the
// quote's JS-string index in the latest content we know.

export interface SeedMarker {
  type: "comment" | "question" | "suggestion";
  /** Text that occurs exactly once in the document's content. */
  quote: string;
  payload: Record<string, unknown>;
}

export interface SeedDoc {
  path: string;
  content: string;
  markers: readonly SeedMarker[];
}

export const SEED_DOCS: readonly SeedDoc[] = [
  {
    path: "Welcome.md",
    content: [
      "# Welcome to DraftMesh",
      "",
      "DraftMesh is a place to write, review and agree on markdown documents together, with people and",
      "with AI agents. Every document is a plain `.md` file, and every change is kept in its history.",
      "",
      "## Roles",
      "",
      "- **Owners** run this server: they invite people and decide what agents may do.",
      "- **Editors** write and change documents.",
      "- **Commenters** read, comment, ask questions and suggest changes.",
      "",
      "## Working with agents",
      "",
      "To let an AI assistant read and review these documents, connect an agent from Settings → Agents.",
      "Agents leave comments and suggestions in the margin, just as people do.",
      "",
    ].join("\n"),
    markers: [
      {
        type: "comment",
        quote: "every change is kept in its history",
        payload: { text: "Open the History panel to compare any two versions." },
      },
      {
        type: "question",
        quote: "connect an agent from Settings → Agents",
        payload: { prompt: "Which assistant should we connect first?" },
      },
    ],
  },
  {
    path: "Guides/Writing a spec.md",
    content: [
      "# Writing a spec",
      "",
      "## Problem",
      "",
      "Say what is wrong today, and for whom. One paragraph is usually enough.",
      "",
      "## Proposal",
      "",
      "Describe the change you want to make, and the choices you considered and set aside.",
      "",
      "## Done when",
      "",
      "- The behaviour is described well enough that someone else could test it.",
      "- Reviewers have resolved their comments.",
      "",
    ].join("\n"),
    markers: [
      {
        type: "suggestion",
        quote: "One paragraph is usually enough.",
        payload: { op: "replace", replacement: "Keep it to one short paragraph." },
      },
    ],
  },
  {
    path: "Notes/Agent policy.md",
    content: [
      "# Agent policy",
      "",
      "A workspace can carry a `draftmesh.policy.yml` file at its root. It says what each role may do:",
      "who may comment, suggest, edit or approve, and which of those need a person to decide rather",
      "than an agent.",
      "",
      "Without the file, the built-in defaults apply: owners may do everything, editors may change",
      "documents, and commenters may comment and suggest. Agents act within the role they were given.",
      "",
      "Owners change the policy from Settings. The file is not a document, so it does not appear in",
      "this list.",
      "",
    ].join("\n"),
    markers: [],
  },
];

/** The subset of `fetch` seeding needs; tests pass a recorder. */
export type SeedFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface SeedReport {
  /** The workspace seeded, or null when none could be listed. */
  workspaceId: string | null;
  /** Paths written. */
  documents: string[];
  /** Markers added. */
  markers: number;
  /** One line per failure; seeding never throws. */
  failures: string[];
}

function docPath(ws: string, path: string): string {
  return `/v1/workspaces/${encodeURIComponent(ws)}/docs/${path.split("/").map(encodeURIComponent).join("/")}`;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function readWrite(res: { json(): Promise<unknown> }): Promise<{ versionId: string | null; content: string | null }> {
  const body = await res.json().catch(() => null);
  if (body === null || typeof body !== "object") return { versionId: null, content: null };
  const rec = body as Record<string, unknown>;
  const v = rec["versionId"];
  const c = rec["content"];
  return { versionId: typeof v === "string" && v !== "" ? v : null, content: typeof c === "string" ? c : null };
}

/** `HTTP 400 (detail)` from an error envelope, or just the status. */
async function httpFailure(res: { status: number; json(): Promise<unknown> }): Promise<string> {
  const body = await res.json().catch(() => null);
  const rec = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const detail = [rec["error"], rec["detail"]].filter((x): x is string => typeof x === "string" && x !== "").join(": ");
  return detail !== "" ? `HTTP ${res.status}, ${detail}` : `HTTP ${res.status}`;
}

/** Writes SEED_DOCS (and their markers) into the first listed workspace. Never throws. */
export async function seedDemo(
  baseUrl: string,
  token: string,
  fetchFn: SeedFetch,
  docs: readonly SeedDoc[] = SEED_DOCS,
): Promise<SeedReport> {
  const report: SeedReport = { workspaceId: null, documents: [], markers: 0, failures: [] };
  const base = baseUrl.replace(/\/+$/, "");
  const auth = { Authorization: `Bearer ${token}` };
  const json = { ...auth, "Content-Type": "application/json" };

  let ws: string | null = null;
  try {
    const res = await fetchFn(`${base}/v1/workspaces`, { method: "GET", headers: auth });
    if (!res.ok) {
      report.failures.push(`list workspaces: HTTP ${res.status}`);
      return report;
    }
    const body = (await res.json()) as unknown;
    const rows = Array.isArray(body)
      ? body
      : body !== null && typeof body === "object" && Array.isArray((body as Record<string, unknown>)["workspaces"])
        ? ((body as Record<string, unknown>)["workspaces"] as unknown[])
        : [];
    const first = rows[0] as Record<string, unknown> | undefined;
    if (first !== undefined && typeof first["ws"] === "string") ws = first["ws"];
  } catch (err) {
    report.failures.push(`list workspaces: ${errorText(err)}`);
    return report;
  }
  if (ws === null) {
    report.failures.push("list workspaces: no workspace to seed");
    return report;
  }
  report.workspaceId = ws;

  for (const doc of docs) {
    const url = `${base}${docPath(ws, doc.path)}`;
    let versionId: string | null;
    let content = doc.content;
    try {
      const res = await fetchFn(url, {
        method: "PUT",
        headers: json,
        body: JSON.stringify({ content: doc.content, baseVersionId: "" }),
      });
      if (!res.ok) {
        report.failures.push(`${doc.path}: create failed (${await httpFailure(res)})`);
        continue;
      }
      const written = await readWrite(res);
      versionId = written.versionId;
      if (written.content !== null) content = written.content;
    } catch (err) {
      report.failures.push(`${doc.path}: create failed (${errorText(err)})`);
      continue;
    }
    if (versionId === null) {
      report.failures.push(`${doc.path}: create answered without a versionId`);
      continue;
    }
    report.documents.push(doc.path);

    for (const marker of doc.markers) {
      try {
        const res = await fetchFn(`${url}/markers`, {
          method: "POST",
          headers: json,
          body: JSON.stringify({
            baseVersionId: versionId,
            type: marker.type,
            anchor: { quote: marker.quote, spliceByteOffset: Math.max(0, content.indexOf(marker.quote)) },
            payload: marker.payload,
          }),
        });
        if (!res.ok) {
          report.failures.push(`${doc.path}: ${marker.type} failed (${await httpFailure(res)})`);
          break;
        }
        const written = await readWrite(res);
        const next = written.versionId;
        if (written.content !== null) content = written.content;
        if (next === null) {
          report.failures.push(`${doc.path}: ${marker.type} answered without a versionId`);
          break;
        }
        versionId = next;
        report.markers += 1;
      } catch (err) {
        report.failures.push(`${doc.path}: ${marker.type} failed (${errorText(err)})`);
        break;
      }
    }
  }
  return report;
}
