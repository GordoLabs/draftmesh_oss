// "All workspaces": the same name and text search, asked of every workspace on
// the caller's own list, a few at a time. There is no cross-workspace route on
// purpose: each answer passes that workspace's own access check, so this can
// never show more than opening each workspace would.
//
// Meaning search is left out: one query would start building an index in every
// workspace.

import { useEffect, useMemo, useRef, useState } from "react";
import type { DocListPage } from "@draftmesh/contracts";
import type { DaemonRequest } from "../connection/connection-store";
import { WORKSPACE_DOC_LIST_PAGE_SIZE, parseDocListPage } from "./docs-store";
import { rankNameHits } from "./fuzzy-name";
import { mergeDocumentHits, type SearchResult } from "./search-results";
import { MIN_TEXT_QUERY_CHARS, TEXT_DEBOUNCE_MS, parseSearchResponsePage } from "./search-store";

const AT_ONCE = 4;
const PER_WORKSPACE = 5;

export interface AllWorkspacesSearch {
  results: SearchResult[];
  searching: boolean;
  /** Workspaces that could not be searched, or not completely. */
  incomplete: number;
  /** Set when every result is for this corrected query instead. */
  correctedQuery?: string;
}

interface Answer {
  results: SearchResult[];
  correctedQuery?: string;
  incomplete: boolean;
}

const NOTHING: AllWorkspacesSearch = { results: [], searching: false, incomplete: 0 };

export function useAllWorkspacesSearch(
  request: DaemonRequest,
  /** The workspaces to ask, the open one first; null while this scope is off. */
  workspaces: readonly string[] | null,
  query: string
): AllWorkspacesSearch {
  const trimmed = query.trim();
  const [run, setRun] = useState<{ key: string; answers: ReadonlyMap<string, Answer> } | null>(null);
  /** Each workspace's first page of documents, listed once while search is open. */
  const listingsRef = useRef(new Map<string, Promise<DocListPage>>());
  const ids = workspaces === null ? null : workspaces.join("\n");
  const key = `${ids}\u0000${trimmed}`;

  useEffect(() => {
    if (ids === null || trimmed.length < MIN_TEXT_QUERY_CHARS) return;
    const controller = new AbortController();
    const { signal } = controller;

    const listing = (ws: string): Promise<DocListPage> => {
      const held = listingsRef.current.get(ws);
      if (held !== undefined) return held;
      const fresh = request(
        `/v1/workspaces/${encodeURIComponent(ws)}/docs?pageSize=${WORKSPACE_DOC_LIST_PAGE_SIZE}`
      ).then(async (res) => {
        const page = res.ok ? parseDocListPage(await res.json()) : null;
        if (page === null) throw new Error("no listing");
        return page;
      });
      // A failed one is asked for again with the next query.
      fresh.catch(() => listingsRef.current.delete(ws));
      listingsRef.current.set(ws, fresh);
      return fresh;
    };

    const ask = async (ws: string): Promise<Answer> => {
      const [list, page] = await Promise.all([
        listing(ws).catch(() => null),
        request(`/v1/workspaces/${encodeURIComponent(ws)}/search`, {
          method: "POST",
          signal,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ query: trimmed, mode: "text", limit: PER_WORKSPACE, correctTypos: true }),
        })
          .then(async (res) => (res.ok ? parseSearchResponsePage(await res.json()) : null))
          .catch(() => null),
      ]);
      const docs = list?.docs ?? [];
      const correctedQuery = page?.correctedQuery;
      const used = correctedQuery ?? trimmed;
      return {
        results: mergeDocumentHits({
          ws,
          query: used,
          docs,
          nameHits: rankNameHits(docs, used, PER_WORKSPACE),
          textHits: page?.hits ?? [],
        }).slice(0, PER_WORKSPACE),
        ...(correctedQuery !== undefined ? { correctedQuery } : {}),
        // Names past the first page were not looked at.
        incomplete: list === null || list.nextCursor !== null || page === null || page.partial === true,
      };
    };

    const timer = setTimeout(() => {
      const waiting = ids.split("\n").filter((ws) => ws !== "");
      const worker = async (): Promise<void> => {
        for (let ws = waiting.shift(); ws !== undefined && !signal.aborted; ws = waiting.shift()) {
          const asked = ws;
          const answer = await ask(asked);
          if (signal.aborted) return;
          setRun((prev) => ({
            key,
            answers: new Map([...(prev?.key === key ? prev.answers : []), [asked, answer]]),
          }));
        }
      };
      for (let i = 0; i < AT_ONCE; i += 1) void worker();
    }, TEXT_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [request, ids, trimmed, key]);

  return useMemo(() => {
    if (ids === null || trimmed.length < MIN_TEXT_QUERY_CHARS) return NOTHING;
    const answers = run?.key === key ? run.answers : new Map<string, Answer>();
    const order = ids.split("\n").filter((ws) => ws !== "");
    const found = order.flatMap((ws) => answers.get(ws) ?? []);
    // One workspace that has the word as typed settles that it is no typo.
    const exact = found.filter((answer) => answer.correctedQuery === undefined && answer.results.length > 0);
    const searching = answers.size < order.length;
    const shown = exact.length > 0 ? exact : searching ? [] : found.filter((answer) => answer.results.length > 0);
    // Several workspaces can correct to different words; show the first one's.
    const correctedQuery = exact.length > 0 ? undefined : shown[0]?.correctedQuery;
    return {
      results: shown
        .filter((answer) => answer.correctedQuery === correctedQuery)
        .flatMap((answer) => answer.results)
        .sort((a, b) => a.tier - b.tier),
      searching,
      incomplete: found.filter((answer) => answer.incomplete).length,
      ...(correctedQuery !== undefined ? { correctedQuery } : {}),
    };
  }, [ids, trimmed, key, run]);
}
