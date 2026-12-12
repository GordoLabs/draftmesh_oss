// Reviewer status — "who has actually looked at this?" (issue #209,
// specs/reviewer-status-design.md D2/D3).
//
// Wraps GET /v1/workspaces/{ws}/docs/{path}/reviewers, a CLOUD, OWNER-GATED
// surface: the local daemon answers 501, a non-owner gets the roster's
// no-leak 404, and a personal (organization-less) cloud account the issue-#300
// 403 `organization_required` — the strip is organization-grade like the rest
// of sharing. All of them — and every other failure — degrade to `null`, and
// the header strip simply does not render. It must never block or error the
// document: the strip is a glance, not a gate.

import { useEffect, useState } from "react";
import { tryParseCapability } from "@draftmesh/contracts";
import type {
  ReviewerReach,
  ReviewerStatus,
  ReviewerStatusPage,
  ReviewerStatusRow,
} from "@draftmesh/contracts";
import type { DaemonRequest } from "../connection/connection-store";

export function reviewersPath(ws: string, path: string): string {
  const encodedWs = encodeURIComponent(ws);
  const encodedPath = path.split("/").map(encodeURIComponent).join("/");
  return `/v1/workspaces/${encodedWs}/docs/${encodedPath}/reviewers`;
}

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return raw !== null && typeof raw === "object" && !Array.isArray(raw);
}

function optString(raw: unknown): string | null | undefined {
  if (raw === undefined || raw === null) return null;
  return typeof raw === "string" ? raw : undefined;
}

const STATUSES: readonly string[] = ["invited", "opened", "commented", "decided"];

function parseReach(raw: unknown): ReviewerReach | null {
  if (raw === "direct" || raw === "workspace" || raw === "request") return raw;
  if (isRecord(raw) && typeof raw["group"] === "string" && raw["group"] !== "") {
    return { group: raw["group"] };
  }
  return null;
}

/**
 * One row, validated field by field. A malformed row is dropped (a strip with
 * one line missing beats no strip); the page parser decides what "unusable"
 * means for the whole answer.
 */
export function parseReviewerRow(raw: unknown): ReviewerStatusRow | null {
  if (!isRecord(raw)) return null;
  const key = raw["key"];
  const kind = raw["kind"];
  const name = raw["name"];
  const status = raw["status"];
  if (typeof key !== "string" || key === "") return null;
  if (kind !== "person") return null;
  if (typeof name !== "string" || name === "") return null;
  if (typeof status !== "string" || !STATUSES.includes(status)) return null;

  const principalId = optString(raw["principalId"]);
  const email = optString(raw["email"]);
  const invitedAt = optString(raw["invitedAt"]);
  if (principalId === undefined || email === undefined || invitedAt === undefined) return null;
  const rawReach = raw["reach"];
  const reach: ReviewerReach[] = Array.isArray(rawReach)
    ? rawReach.map(parseReach).filter((r): r is ReviewerReach => r !== null)
    : [];
  const rawCapability = raw["capability"];
  const capability =
    rawCapability === null || rawCapability === undefined ? null : tryParseCapability(rawCapability);

  const rawRequest = raw["request"];
  let request: ReviewerStatusRow["request"] = null;
  if (isRecord(rawRequest)) {
    const markerId = rawRequest["markerId"];
    const requestedAt = optString(rawRequest["requestedAt"]);
    const requestedBy = rawRequest["requestedBy"];
    if (typeof markerId !== "string" || requestedAt === undefined || typeof requestedBy !== "string") {
      return null;
    }
    request = { markerId, requestedAt, requestedBy, open: rawRequest["open"] === true };
  }

  const rawOpened = raw["opened"];
  let opened: ReviewerStatusRow["opened"] = null;
  if (isRecord(rawOpened)) {
    const firstAt = rawOpened["firstAt"];
    const lastAt = rawOpened["lastAt"];
    const count = rawOpened["count"];
    if (typeof firstAt !== "string" || typeof lastAt !== "string" || typeof count !== "number") {
      return null;
    }
    opened = { firstAt, lastAt, count };
  }

  const rawCommented = raw["commented"];
  let commented: ReviewerStatusRow["commented"] = null;
  if (isRecord(rawCommented)) {
    const count = rawCommented["count"];
    const lastAt = optString(rawCommented["lastAt"]);
    if (typeof count !== "number" || lastAt === undefined) return null;
    commented = { count, lastAt };
  }

  const rawDecided = raw["decided"];
  let decided: ReviewerStatusRow["decided"] = null;
  if (isRecord(rawDecided)) {
    const decision = rawDecided["decision"];
    const at = optString(rawDecided["at"]);
    const versionId = optString(rawDecided["versionId"]);
    if (
      (decision !== "approved" && decision !== "changes_requested") ||
      at === undefined ||
      versionId === undefined
    ) {
      return null;
    }
    decided = {
      decision,
      at,
      versionId,
      stale: rawDecided["stale"] === true,
      external: rawDecided["external"] === true,
    };
  }

  return {
    key,
    kind,
    name,
    principalId,
    email,
    reach,
    capability,
    invitedAt,
    request,
    opened,
    commented,
    decided,
    status: status as ReviewerStatus,
    resolvable: raw["resolvable"] !== false,
    // Issue #944 D5: carried only as the explicit `false` the server proves.
    ...(raw["accountKnown"] === false ? { accountKnown: false as const } : {}),
  };
}

export function parseReviewerStatusPage(raw: unknown): ReviewerStatusPage | null {
  if (!isRecord(raw)) return null;
  const rows = raw["reviewers"];
  const hash = raw["contentHash"];
  const versionId = optString(raw["versionId"]);
  if (!Array.isArray(rows) || typeof hash !== "string" || versionId === undefined) return null;
  return {
    reviewers: rows.map(parseReviewerRow).filter((r): r is ReviewerStatusRow => r !== null),
    contentHash: hash,
    versionId,
  };
}

/** Null on ANY failure — 501, 404, non-200, malformed body, abort, transport. */
export async function fetchReviewerStatus(
  request: DaemonRequest,
  ws: string,
  path: string,
  signal: AbortSignal
): Promise<ReviewerStatusPage | null> {
  try {
    const res = await request(reviewersPath(ws, path), { signal, cache: "no-store" });
    if (!res.ok) return null;
    return parseReviewerStatusPage(await res.json());
  } catch {
    return null;
  }
}

export type ReviewerStatusState =
  | { status: "idle" }
  | { status: "loading"; previous: ReviewerStatusPage | null }
  | { status: "loaded"; page: ReviewerStatusPage }
  | { status: "unavailable" };

/**
 * The strip's data. Refetches when the document (`ws`/`path`) changes and
 * whenever `revision` changes — the caller passes the document's versionId
 * (a new comment or decision) plus a counter it bumps when the Share panel
 * closes (a new grant or link), the two moments the answer can move.
 *
 * While a refetch is in flight the previous page stays rendered: the strip
 * must never flicker to nothing because someone else saved.
 */
export function useReviewerStatus(args: {
  request: DaemonRequest;
  ws: string | null;
  path: string | null;
  revision: string;
  /** False disables the fetch entirely (e.g. a document that cannot carry markers). */
  enabled: boolean;
}): ReviewerStatusState {
  const { request, ws, path, revision, enabled } = args;
  const [state, setState] = useState<ReviewerStatusState>({ status: "idle" });

  useEffect(() => {
    if (!enabled || ws === null || path === null) {
      setState({ status: "idle" });
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    let cancelled = false;
    setState((prev) => ({
      status: "loading",
      previous: prev.status === "loaded" ? prev.page : prev.status === "loading" ? prev.previous : null,
    }));
    void (async () => {
      const page = await fetchReviewerStatus(request, ws, path, controller.signal);
      clearTimeout(timer);
      if (cancelled) return;
      setState(page === null ? { status: "unavailable" } : { status: "loaded", page });
    })();
    return () => {
      cancelled = true;
      controller.abort();
      clearTimeout(timer);
    };
    // `revision` is a refetch trigger, not data.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request, ws, path, revision, enabled]);

  // A document switch must not show the previous document's reviewers even
  // for one frame; the effect above resets through `loading` with the prior
  // page, so the caller keys on ws/path to drop it. Done here instead so no
  // caller can forget.
  const [seenFor, setSeenFor] = useState<string>("");
  const docKey = `${ws ?? ""} ${path ?? ""}`;
  useEffect(() => {
    setSeenFor(docKey);
  }, [docKey]);
  if (seenFor !== docKey && state.status === "loading") return { status: "loading", previous: null };
  return state;
}
