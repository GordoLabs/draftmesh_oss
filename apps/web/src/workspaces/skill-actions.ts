// Skill export client call (issue #257, D6).
//
// EXPORT — `GET /v1/workspaces/{ws}/export?format=skill` answers a zip. Like
// `doc-export.ts`, the bytes are fetched through the `DaemonRequest` closure
// (which carries the session) and handed to the browser as a short-lived
// object URL. Validation (D3) runs server-side FIRST and a failing skill
// answers 422 `skill_invalid` carrying the problem list — which is a result to
// render, not an error to apologise for, so it has its own outcome arm.
//
// Installing a skill into a harness on a person's computer was a local-host
// door; the hosted service has no user filesystem, so that door and its
// client calls are gone (#1407 Wave D).
//
// Nothing here decides whether a skill is valid: the verdict and the problem
// list are the host's (engine `validateSkillFolder`), rendered verbatim.

import { isErrorEnvelope, skillSlugFromName, type SkillProblem } from "@draftmesh/contracts";
import type { DaemonRequest } from "../connection/connection-store";

/**
 * The D3 name-mismatch ADVICE, mirrored from
 * `packages/engine/src/skills/validate.ts` (`skillNameMismatchAdvice`) rather
 * than imported from it.
 *
 * Why the duplication, which is otherwise exactly what this repo forbids:
 * `@draftmesh/engine/skills/validate` imports `docs/workspace-map.js` for the
 * frontmatter reader, and that module pulls in `semantic-index.js` and
 * `@draftmesh/platform/obs/metrics` — a graph that reaches `node:crypto`. In a
 * browser Vite externalises it and the whole React tree throws on mount
 * (caught by a real-browser run, never by the node-environment unit suites).
 * The SLUG RULE itself is not duplicated: `skillSlugFromName` comes from
 * contracts, which is where both sides already read it.
 *
 * Follow-up worth filing: split the pure skill validator out of the module
 * that owns the sweep, so the web can import the real one.
 */
export function skillNameMismatchAdvice(workspaceName: string, skillName: string | undefined): string | null {
  if (skillName === undefined || skillName === "" || workspaceName === "") return null;
  if (skillSlugFromName(workspaceName) === skillName) return null;
  return `This workspace is called \u201C${workspaceName}\u201D; the skill is \u0060${skillName}\u0060. Harnesses use the skill's name \u2014 renaming the workspace never changes it.`;
}

export function skillExportPath(ws: string): string {
  return `/v1/workspaces/${encodeURIComponent(ws)}/export?format=skill`;
}

/**
 * Filename for the downloaded zip: the server's Content-Disposition when
 * present, else `<workspace label>.zip`. The server's name is the skill's
 * frontmatter `name` (D6), which is the one the harness will see — so it wins
 * over anything derived client-side from the workspace's display name.
 */
export function skillExportFilename(res: Response, fallbackName: string): string {
  const header = res.headers?.get?.("content-disposition") ?? "";
  const star = /filename\*=UTF-8''([^;]+)/i.exec(header ?? "");
  if (star?.[1] !== undefined) {
    try {
      return decodeURIComponent(star[1]);
    } catch {
      // fall through to the plain filename
    }
  }
  const plain = /filename="([^"]+)"/i.exec(header ?? "");
  if (plain?.[1] !== undefined) return plain[1];
  const base = fallbackName.trim().replace(/[/\\]/g, "-");
  return `${base === "" ? "skill" : base}.zip`;
}

export type SkillExportOutcome =
  | { ok: true; filename: string }
  /** 422 skill_invalid — the check refused it; render the problems, not an error. */
  | { ok: false; kind: "invalid"; problems: SkillProblem[]; message: string }
  | { ok: false; kind: "failed"; message: string };

/** Pull the problem list out of a 422 body. Absent ⇒ empty, never a guess. */
export function problemsFromBody(body: unknown): SkillProblem[] {
  if (body === null || typeof body !== "object") return [];
  const rec = body as Record<string, unknown>;
  // The contract carries them as a SIBLING of `detail` (`detail` is typed
  // `string`, so an object there would fail `isErrorEnvelope`); an older or
  // differently-shaped host that nested them under `detail` is read too.
  const candidates: unknown[] = [rec["problems"], (rec["detail"] as Record<string, unknown> | undefined)?.["problems"]];
  for (const candidate of candidates) {
    if (!Array.isArray(candidate)) continue;
    const out: SkillProblem[] = [];
    for (const item of candidate) {
      if (item === null || typeof item !== "object") continue;
      const p = item as Record<string, unknown>;
      if (typeof p["code"] !== "string" || typeof p["message"] !== "string") continue;
      const problem: SkillProblem = { code: p["code"], message: p["message"] };
      if (typeof p["path"] === "string") problem.path = p["path"];
      out.push(problem);
    }
    if (out.length > 0) return out;
  }
  return [];
}

export async function downloadSkillExport(
  request: DaemonRequest,
  ws: string,
  fallbackName: string
): Promise<SkillExportOutcome> {
  let res: Response;
  try {
    res = await request(skillExportPath(ws));
  } catch {
    return { ok: false, kind: "failed", message: "Export failed — couldn't reach DraftMesh." };
  }
  if (!res.ok) {
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    const message = isErrorEnvelope(body) && body.message !== "" ? body.message : `Export failed (${res.status}).`;
    if (res.status === 422) {
      return { ok: false, kind: "invalid", problems: problemsFromBody(body), message };
    }
    return { ok: false, kind: "failed", message };
  }

  let blob: Blob;
  try {
    blob = await res.blob();
  } catch {
    return { ok: false, kind: "failed", message: "Export failed — couldn't read the file." };
  }
  const filename = skillExportFilename(res, fallbackName);
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
  return { ok: true, filename };
}
