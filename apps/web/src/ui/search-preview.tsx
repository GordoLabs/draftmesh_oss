// The preview beside the search results: the part of the selected document that
// matched, as plain headings, paragraphs and lists with the searched words
// marked. Enough to tell "yes, this one" without opening it. It is deliberately
// not the document view: no editor, no images, no embedded pages.

import { useEffect, useRef, useState, type JSX } from "react";
import type { DaemonRequest } from "../connection/connection-store";
import { docReadPath } from "../workspaces/doc-read-store";
import { resultKey, type SearchResult } from "../workspaces/search-results";
import { snippetPlainText } from "../inbox/snippet-text";
import { HighlightedText } from "./highlighted-text";
import { stripSpansWithMap } from "@draftmesh/engine/docs/strip-markers";
import { anchorDisplayText } from "../workspaces/anchor-display";
import { renderStrippedSpans } from "./markdown-strip";

/** Holding an arrow key must not read every document it passes. */
const SETTLE_MS = 150;
const BLOCKS_SHOWN = 14;
/** How far above the match its heading is looked for. */
const LINES_BACK = 12;
const HEADING = /^ {0,3}#{1,6}\s/;
const ITEM = /^\s*(?:[-*+]|\d+[.)])\s/;
const MARKDOWN = /\.(md|markdown)$/i;

interface Block {
  kind: "heading" | "text" | "item";
  text: string;
}

/**
 * The blocks to show: from the heading above the match (or its paragraph, or
 * the start), as plain text. `offset` indexes `content` as the host sent it.
 */
export function previewBlocks(content: string, offset: number | undefined): Block[] {
  const spans = renderStrippedSpans(content);
  const { text } = stripSpansWithMap(content, spans);
  const raw = offset ?? 0;
  const at = raw - spans.reduce((n, span) => n + Math.max(0, Math.min(raw, span.end) - span.start), 0);

  const lines = text.split(/\r?\n/);
  // Front matter is for programs.
  const first = lines[0] === "---" ? lines.indexOf("---", 1) + 1 : 0;
  let hit = 0;
  for (let end = 0; hit < lines.length - 1; hit += 1) {
    end += lines[hit]!.length + 1;
    if (end > at) break;
  }
  let from = Math.max(first, hit);
  if (from - first <= LINES_BACK) from = first;
  else {
    const back = lines.slice(from - LINES_BACK, from + 1).reverse();
    const heading = back.findIndex((line) => HEADING.test(line));
    const blank = back.findIndex((line) => line.trim() === "");
    from -= heading !== -1 ? heading : blank !== -1 ? blank : LINES_BACK;
  }

  const blocks: Block[] = [];
  let paragraph: string[] = [];
  const add = (kind: Block["kind"], source: string): void => {
    const plain = anchorDisplayText(source);
    if (plain !== "" && !/^[\s|:`~-]+$/.test(plain)) blocks.push({ kind, text: plain });
  };
  const flush = (): void => {
    if (paragraph.length > 0) add(ITEM.test(paragraph[0]!) ? "item" : "text", paragraph.join(" "));
    paragraph = [];
  };
  for (const line of lines.slice(from)) {
    if (blocks.length >= BLOCKS_SHOWN) break;
    const heading = HEADING.test(line);
    if (heading || ITEM.test(line) || /^\s*(?:\||```|~~~|$)/.test(line)) flush();
    if (heading) add("heading", line);
    else if (line.trim() !== "" && !/^\s*(?:```|~~~)/.test(line)) paragraph.push(line);
  }
  flush();
  return blocks.slice(0, BLOCKS_SHOWN);
}

export function SearchPreview(props: {
  request: DaemonRequest;
  result: SearchResult;
  name: string;
  words: readonly string[];
}): JSX.Element {
  const { request, result, name, words } = props;
  const key = resultKey(result);
  const isMarkdown = MARKDOWN.test(result.path);
  /** What was read while search is open; null: it could not be. */
  const readsRef = useRef(new Map<string, string | null>());
  const [, setReads] = useState(0);

  useEffect(() => {
    if (!isMarkdown || readsRef.current.has(key)) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      request(docReadPath(result.ws, result.path), { signal: controller.signal })
        .then(async (res) => {
          const body = res.ok ? ((await res.json()) as { content?: unknown }) : null;
          return typeof body?.content === "string" ? body.content : null;
        })
        .catch(() => null)
        .then((content) => {
          if (controller.signal.aborted) return;
          readsRef.current.set(key, content);
          setReads((n) => n + 1);
        });
    }, SETTLE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [request, key, isMarkdown, result.ws, result.path]);

  const content = readsRef.current.get(key);
  const snippet = result.hit.snippet;
  const blocks =
    typeof content === "string"
      ? previewBlocks(content, result.hit.offset)
      : snippet !== undefined
        ? [{ kind: "text" as const, text: isMarkdown ? snippetPlainText(snippet) : snippet }]
        : [];
  const readable = isMarkdown && content !== null;

  return (
    <div
      // What is here is also behind Enter; a screen reader hears the row, which
      // carries the same passage.
      aria-hidden="true"
      data-dm-search-preview={result.path}
      className="h-full overflow-hidden px-6 py-5"
    >
      <p className="text-[17px] font-bold leading-6 text-zinc-900">
        <HighlightedText text={name} words={words} />
      </p>
      <div className="mt-3 flex flex-col gap-2.5 text-[13.5px] leading-[1.6] text-zinc-800">
        {blocks
          .filter((block, i) => !(i === 0 && block.kind === "heading" && block.text === name))
          .map((block, i) => (
            <p
              key={i}
              className={
                block.kind === "heading"
                  ? "pt-1 font-bold text-zinc-900"
                  : block.kind === "item"
                    ? "relative pl-4 before:absolute before:left-1 before:content-['•']"
                    : ""
              }
            >
              <HighlightedText text={block.text} words={words} />
            </p>
          ))}
        {blocks.length === 0 && !readable ? (
          <p className="text-zinc-500">No preview for this document. Open it to read it.</p>
        ) : null}
      </div>
    </div>
  );
}
