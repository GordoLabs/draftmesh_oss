// One row per document. A document can be found by its name, by its text and by
// its meaning, and the lanes that find it answer at different times; this merges
// them into "Documents" (found by name or text) and "Related" (found by meaning
// alone).
//
// Order of Documents:
//   1. every typed word is in the title or the path: what people type most is a name;
//   2. the words are in the text;
//   3. the letters are in the path, in order ("apds" for api-design.md): worth
//      offering, but never above a document that really says the word.

import type { DocListItem, SearchHit } from "@draftmesh/contracts";
import { queryWords } from "../ui/highlighted-text";

export interface SearchResult {
  /** The workspace it is in. */
  ws: string;
  path: string;
  title?: string;
  /** What opening it hands over: the text or meaning match where there is one, so it lands on it. */
  hit: SearchHit;
  kind: "document" | "related";
  /** 1, 2 or 3: which rule above placed it, so several workspaces can be merged by it. */
  tier: 1 | 2 | 3;
}

export const resultKey = (result: Pick<SearchResult, "ws" | "path">): string => `${result.ws}\n${result.path}`;

export function mergeDocumentHits(input: {
  ws: string;
  query: string;
  docs: readonly DocListItem[];
  nameHits: readonly SearchHit[];
  textHits: readonly SearchHit[];
}): SearchResult[] {
  const { ws, docs, nameHits, textHits } = input;
  const words = queryWords(input.query.toLowerCase());
  const titles = new Map(docs.map((doc) => [doc.path, doc.title?.trim()] as const));
  const texts = new Map(textHits.map((hit) => [hit.path, hit] as const));
  const toResult = (hit: SearchHit, tier: 1 | 2 | 3): SearchResult => {
    const title = titles.get(hit.path);
    return {
      ws,
      path: hit.path,
      hit: texts.get(hit.path) ?? hit,
      kind: "document",
      tier,
      ...(title !== undefined && title !== "" ? { title } : {}),
    };
  };
  const named: SearchHit[] = [];
  const loose: SearchHit[] = [];
  for (const hit of nameHits) {
    const name = `${titles.get(hit.path) ?? ""}\n${hit.path}`.toLowerCase();
    (words.every((word) => name.includes(word)) ? named : loose).push(hit);
  }
  const seen = new Set<string>();
  return ([named, textHits, loose] as const).flatMap((hits, i) =>
    hits.flatMap((hit) => {
      if (seen.has(hit.path)) return [];
      seen.add(hit.path);
      return [toResult(hit, (i + 1) as 1 | 2 | 3)];
    })
  );
}

/** The meaning matches that Documents doesn't already show. */
export function relatedHits(
  ws: string,
  docs: readonly DocListItem[],
  semanticHits: readonly SearchHit[],
  shown: readonly SearchResult[]
): SearchResult[] {
  const have = new Set(shown.map((result) => result.path));
  const titles = new Map(docs.map((doc) => [doc.path, doc.title?.trim()] as const));
  return semanticHits
    .filter((hit) => !have.has(hit.path))
    .map((hit) => {
      const title = titles.get(hit.path);
      return { ws, path: hit.path, hit, kind: "related", tier: 3, ...(title !== undefined && title !== "" ? { title } : {}) };
    });
}
