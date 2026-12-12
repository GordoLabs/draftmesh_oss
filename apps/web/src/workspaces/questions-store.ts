// Questions route client — the "Found in the text" half of Needs deciding
// (issue #250, spec D3/D4/D5).
//
// Wraps GET /v1/workspaces/{ws}/docs/{path}/questions, which answers
//   { versionId, contentHash, open, resolved, candidates, truncated }
// — detected, NOT tracked, questions still sitting in the prose. Every
// candidate is read-only: promoting one is a `POST …/markers` a principal
// performs ("Track as question"), never something this module does.
//
// DEGRADES SILENTLY, ALWAYS. A host that has not shipped the route answers
// 501, an older daemon 404, and a phone on a train nothing at all. All three —
// and a malformed body — land as `null`, the Found-in-the-text list simply
// does not render, and the TRACKED open questions (which come from the
// markers already in hand, never from here) are untouched. The block is a
// glance, not a gate; it must never block or error the document.
//
// DISMISSAL IS PER-BROWSER, by design (spec D3): the honest alternatives are a
// marker write — which is the thing dismissal exists to avoid — or a sidecar
// store, which the file-on-disk format forbids. So it is localStorage, every
// access wrapped, and a dismissed candidate reappears in another browser.

import { useCallback, useEffect, useState } from "react";
import type { QuestionCandidate } from "@draftmesh/engine/docs/question-detect";
import type { DaemonRequest } from "../connection/connection-store";

export type { QuestionCandidate };

export interface DocQuestionsPage {
  versionId: string;
  contentHash: string;
  /** Open question MARKERS the daemon counted. Advisory only — the badge and
   *  the Needs-deciding count are computed from the markers in hand, so they
   *  stay correct even when this route is unavailable. */
  open: number;
  resolved: number;
  candidates: QuestionCandidate[];
  truncated: boolean;
}

export function questionsPath(ws: string, path: string): string {
  const encodedWs = encodeURIComponent(ws);
  const encodedPath = path.split("/").map(encodeURIComponent).join("/");
  return `/v1/workspaces/${encodedWs}/docs/${encodedPath}/questions`;
}

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return raw !== null && typeof raw === "object" && !Array.isArray(raw);
}

/**
 * One candidate, validated field by field. A malformed row is DROPPED rather
 * than failing the page: a list with one row missing beats no list. The
 * required set is exactly what the Track action needs to build an anchor
 * (`quote` + `spliceByteOffset`) plus what the row renders (`id`, `text`).
 */
export function parseQuestionCandidate(raw: unknown): QuestionCandidate | null {
  if (!isRecord(raw)) return null;
  const id = raw["id"];
  const text = raw["text"];
  const quote = raw["quote"];
  const line = raw["line"];
  const offset = raw["spliceByteOffset"];
  const source = raw["source"];
  if (typeof id !== "string" || id === "") return null;
  if (typeof text !== "string" || text === "") return null;
  if (typeof quote !== "string" || quote === "") return null;
  if (typeof line !== "number" || !Number.isFinite(line)) return null;
  if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0) return null;
  if (source !== "section" && source !== "interrogative" && source !== "prefix") return null;

  const candidate: QuestionCandidate = {
    id,
    text,
    line,
    spliceByteOffset: offset,
    quote,
    source,
  };
  const rawHeading = raw["heading"];
  if (isRecord(rawHeading)) {
    const headingText = rawHeading["text"];
    const slug = rawHeading["slug"];
    // A heading is decoration on the row — a bad one costs the section label,
    // never the candidate itself.
    if (typeof headingText === "string" && typeof slug === "string") {
      candidate.heading = { text: headingText, slug };
    }
  }
  return candidate;
}

export function parseDocQuestionsPage(raw: unknown): DocQuestionsPage | null {
  if (!isRecord(raw)) return null;
  const versionId = raw["versionId"];
  const contentHash = raw["contentHash"];
  const open = raw["open"];
  const resolved = raw["resolved"];
  const candidates = raw["candidates"];
  if (typeof versionId !== "string") return null;
  if (typeof contentHash !== "string") return null;
  if (typeof open !== "number" || typeof resolved !== "number") return null;
  if (!Array.isArray(candidates)) return null;
  return {
    versionId,
    contentHash,
    open,
    resolved,
    candidates: candidates
      .map(parseQuestionCandidate)
      .filter((c): c is QuestionCandidate => c !== null),
    truncated: raw["truncated"] === true,
  };
}

/** Null on ANY failure — 501, 404, non-200, malformed body, abort, transport. */
export async function fetchDocQuestions(
  request: DaemonRequest,
  ws: string,
  path: string,
  signal: AbortSignal
): Promise<DocQuestionsPage | null> {
  try {
    const res = await request(questionsPath(ws, path), { signal, cache: "no-store" });
    if (!res.ok) return null;
    return parseDocQuestionsPage(await res.json());
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Per-browser dismissal (spec D3)
// ---------------------------------------------------------------------------

export const DISMISSED_QUESTIONS_KEY = "draftmesh.questions.dismissed";

/** NUL: the one character a path and a candidate id can never contain.
 *  Built from its code point rather than written as a literal — a raw NUL
 *  byte in a source file is an editor-and-diff hazard for no gain. */
const DISMISSAL_SEPARATOR = String.fromCharCode(0);

/** `docPath` + `id`, joined on a character neither can contain. */
export function dismissalKey(docPath: string, id: string): string {
  return `${docPath}${DISMISSAL_SEPARATOR}${id}`;
}

/**
 * Every read is wrapped: localStorage THROWS on access in a private window,
 * with site data blocked, and inside a thumbnail/preview context — and an
 * unreadable dismissal list must cost a hidden row, never the panel.
 */
function readDismissed(): Set<string> {
  try {
    const raw = localStorage.getItem(DISMISSED_QUESTIONS_KEY);
    if (raw === null) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((e): e is string => typeof e === "string"));
  } catch {
    return new Set();
  }
}

function writeDismissed(entries: Set<string>): void {
  try {
    localStorage.setItem(DISMISSED_QUESTIONS_KEY, JSON.stringify([...entries]));
  } catch {
    // Quota, a blocked store, a private window — the in-memory Set still hides
    // the row for this session, which is the whole of what dismissal promises.
  }
}

export interface DismissedCandidates {
  isDismissed(docPath: string, id: string): boolean;
  dismiss(docPath: string, id: string): void;
}

/** The dismissal list, loaded once per mount and written through on each dismiss. */
export function useDismissedCandidates(): DismissedCandidates {
  const [entries, setEntries] = useState<Set<string>>(() => readDismissed());

  const dismiss = useCallback((docPath: string, id: string): void => {
    setEntries((prev) => {
      const key = dismissalKey(docPath, id);
      if (prev.has(key)) return prev;
      // Re-read before writing so a dismissal made in another tab (or by an
      // earlier mount of this component) is not clobbered by this one's
      // snapshot — the list is append-only, so a union is always correct.
      const merged = new Set([...readDismissed(), ...prev, key]);
      writeDismissed(merged);
      return merged;
    });
  }, []);

  const isDismissed = useCallback(
    (docPath: string, id: string): boolean => entries.has(dismissalKey(docPath, id)),
    [entries]
  );

  return { isDismissed, dismiss };
}

// ---------------------------------------------------------------------------
// The hook
// ---------------------------------------------------------------------------

export type DocQuestionsState =
  | { status: "idle" }
  | { status: "loading"; previous: DocQuestionsPage | null }
  | { status: "loaded"; page: DocQuestionsPage }
  | { status: "unavailable" };

/**
 * Refetches when the document (`ws`/`path`) changes and whenever `revision`
 * changes. The caller passes the document's versionId, which covers all three
 * moments the answer can move: the first load, a marker op adopting the
 * daemon's canonical content (every op advances the version), and a Track —
 * which IS a marker op, so it needs no trigger of its own.
 *
 * While a refetch is in flight the previous page stays rendered: the list must
 * never flicker to nothing because somebody else saved.
 *
 * Modelled on `useReviewerStatus` deliberately — same abort/timeout/cancelled
 * discipline, same `seenFor` doc-key guard so a document switch can never show
 * the previous document's candidates for even one frame.
 */
export function useDocQuestions(args: {
  request: DaemonRequest;
  ws: string | null;
  path: string | null;
  revision: string;
  /** False disables the fetch entirely (e.g. a document that cannot carry markers). */
  enabled: boolean;
}): DocQuestionsState {
  const { request, ws, path, revision, enabled } = args;
  const [state, setState] = useState<DocQuestionsState>({ status: "idle" });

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
      const page = await fetchDocQuestions(request, ws, path, controller.signal);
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

  const [seenFor, setSeenFor] = useState<string>("");
  const docKey = `${ws ?? ""} ${path ?? ""}`;
  useEffect(() => {
    setSeenFor(docKey);
  }, [docKey]);
  if (seenFor !== docKey && state.status === "loading") return { status: "loading", previous: null };
  return state;
}

/** The page the block should render from: the last successful read, held
 *  through a refetch so the list does not blink out because somebody saved.
 *  EVERY derived value must go through this — reading `state.page` directly
 *  works only in the `loaded` arm and silently reverts to a default mid-refetch. */
export function currentQuestionsPage(state: DocQuestionsState): DocQuestionsPage | null {
  if (state.status === "loaded") return state.page;
  if (state.status === "loading") return state.previous;
  return null;
}

/** The candidates currently worth showing: whatever the last successful read
 *  returned, minus this browser's dismissals. Empty while unavailable. */
export function visibleCandidates(
  state: DocQuestionsState,
  docPath: string,
  dismissed: DismissedCandidates
): QuestionCandidate[] {
  const page = currentQuestionsPage(state);
  if (page === null) return [];
  return page.candidates.filter((c) => !dismissed.isDismissed(docPath, c.id));
}
