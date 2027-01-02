// Text with the words a person typed marked in it: the Files filter and the
// search results. Matching is literal and case-insensitive.

import { Fragment, type JSX } from "react";

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The words of a typed query, longest first so "roadmap" wins over "road". */
export function queryWords(query: string): string[] {
  const words = query.split(/\s+/).filter((w) => w !== "");
  return [...new Set(words)].sort((a, b) => b.length - a.length);
}

export function HighlightedText(props: { text: string; words: readonly string[] }): JSX.Element {
  const { text, words } = props;
  if (words.length === 0) return <>{text}</>;
  // One capture group, so `split` puts every match at an odd index.
  const parts = text.split(new RegExp(`(${words.map(escapeRegExp).join("|")})`, "gi"));
  return (
    <>
      {parts.map((part, i) =>
        i % 2 === 1 ? (
          <mark key={i} className="rounded-[3px] bg-[var(--dm-highlight)] text-inherit">
            {part}
          </mark>
        ) : (
          <Fragment key={i}>{part}</Fragment>
        )
      )}
    </>
  );
}
