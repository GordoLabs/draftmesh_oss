// ---------------------------------------------------------------------------
// Rename reference-rewrite compute (CWEB-004), lifted from the daemon's
// docs/rename.ts so both DocStore implementations share one link-rewrite rule
// — the daemon module delegates here. Pure content-in/content-out: directory
// walking (fs) vs snapshot-key iteration (backend) stays in each
// implementation.
// ---------------------------------------------------------------------------

import * as path from "node:path";
import { findCommentRegions, findMarkerRegions } from "@draftmesh/contracts";

const MARKDOWN_EXTS = new Set([".md", ".markdown"]);

export function hasMarkdownExt(name: string): boolean {
  const lower = name.toLowerCase();
  const dot = lower.lastIndexOf(".");
  if (dot === -1) return false;
  return MARKDOWN_EXTS.has(lower.slice(dot));
}

/** Check if a string has a URL scheme (e.g. https://, http://, ftp://) */
function hasUrlScheme(s: string): boolean {
  return /^[a-z][a-z0-9+.\-]*:/i.test(s);
}

/**
 * Scan a referrer file and rewrite any confident markdown links that point
 * to `fromRel` (normalized workspace-relative POSIX path), repointing them
 * to `toRel`.
 *
 * Returns the (possibly modified) content, whether any links were updated,
 * and any skipped items for this file.
 */
export function processReferrerContent(
  content: string,
  referrerRel: string,
  fromRel: string,
  toRel: string
): { newContent: string; updated: boolean; skippedReasons: string[] } {
  const commentRegions = findCommentRegions(content);
  const fromBasename = path.posix.basename(fromRel);
  // A marker's bytes are never edited: a new name can break its JSON (dropping a request that needs a
  // person) or complete a broken one, and a sign-off's note is the reviewer's record.
  const markerRegions = findMarkerRegions(content);

  const skippedReasonsSet = new Set<string>();
  let resultContent = content;
  let anyUpdated = false;

  // Track all markdown link spans so we can exclude them from bare-text scan
  const linkSpans: Array<{ start: number; end: number }> = [];

  // We need to process matches and track their positions (before any replacement shifts indices)
  // Strategy: collect all matches with their info, then do replacements in reverse order
  // (so indices remain valid).

  const linkRegex = /\[[^\]]*\]\(([^)]+)\)/g;
  const matches: Array<{
    fullMatch: string;
    matchStart: number;
    matchEnd: number;
    rawTarget: string;
    linkText: string;
  }> = [];

  let m: RegExpExecArray | null;
  while ((m = linkRegex.exec(content)) !== null) {
    const fullMatch = m[0];
    const rawTarget = m[1] ?? "";
    // Extract link text: everything between [ and ]
    const textEnd = fullMatch.indexOf("](");
    const linkText = fullMatch.slice(1, textEnd);
    matches.push({
      fullMatch,
      matchStart: m.index,
      matchEnd: m.index + fullMatch.length,
      rawTarget,
      linkText,
    });
    linkSpans.push({ start: m.index, end: m.index + fullMatch.length });
  }

  // Collect replacements (in reverse order to preserve indices)
  const replacements: Array<{
    start: number;
    end: number;
    newText: string;
  }> = [];

  for (const match of matches) {
    if (markerRegions.some((r) => match.matchStart < r.end && match.matchEnd > r.start)) continue;
    const rawTarget = match.rawTarget;
    const trimmed = rawTarget.trim();

    // Split off title (e.g. "path.md "Title"" — take first whitespace-separated token)
    const firstToken = trimmed.split(/\s+/)[0] ?? "";

    // Split off fragment
    const hashIdx = firstToken.indexOf("#");
    const pathPart = hashIdx !== -1 ? firstToken.slice(0, hashIdx) : firstToken;
    const fragment = hashIdx !== -1 ? firstToken.slice(hashIdx) : "";

    // Preserve any title suffix after the path
    const afterFirstToken = trimmed.slice(firstToken.length);

    if (hasUrlScheme(pathPart)) {
      // External URL — check if same basename
      if (path.posix.basename(pathPart) === fromBasename) {
        skippedReasonsSet.add("external-url");
      }
      // Otherwise ignore
      continue;
    }

    if (pathPart === "") {
      // Fragment-only link or empty target — ignore
      continue;
    }

    // Resolve relative to referrer's directory
    const referrerDir = path.posix.dirname(referrerRel);
    const resolved = path.posix.normalize(path.posix.join(referrerDir, pathPart));

    if (resolved === fromRel) {
      // Confident match — rewrite
      const newTarget = path.posix.relative(referrerDir, toRel);
      const newTargetWithFragment = newTarget + fragment + afterFirstToken;
      const newLink = `[${match.linkText}](${newTargetWithFragment})`;
      replacements.push({
        start: match.matchStart,
        end: match.matchEnd,
        newText: newLink,
      });
    } else if (path.posix.basename(pathPart) === fromBasename) {
      // Same filename, resolves to a different path — ambiguous
      skippedReasonsSet.add("ambiguous-link");
    }
    // Else: unrelated link — ignore
  }

  // Apply replacements in reverse order
  if (replacements.length > 0) {
    // Sort descending by start position
    replacements.sort((a, b) => b.start - a.start);
    for (const rep of replacements) {
      resultContent =
        resultContent.slice(0, rep.start) + rep.newText + resultContent.slice(rep.end);
    }
    anyUpdated = true;
  }

  // Check for bare-text mentions of the basename (NOT inside any link span or comment region)
  // We scan the ORIGINAL content for these (before replacements), checking spans from original
  let bareIdx = 0;
  const barenameStr = fromBasename;
  while (bareIdx < content.length) {
    const found = content.indexOf(barenameStr, bareIdx);
    if (found === -1) break;
    const foundEnd = found + barenameStr.length;

    // Is it inside a comment region?
    let inComment = false;
    for (const region of commentRegions) {
      if (found >= region.start && found < region.end) {
        inComment = true;
        break;
      }
    }

    // Is it inside a markdown link span?
    let inLink = false;
    for (const span of linkSpans) {
      if (found >= span.start && found < span.end) {
        inLink = true;
        break;
      }
    }

    if (!inComment && !inLink) {
      skippedReasonsSet.add("bare-text");
      break; // one bare-text skip per file is enough
    }

    bareIdx = foundEnd;
  }

  // Nor may a rewritten link outside them open, close or swallow one: such a file is left as it was.
  if (anyUpdated) {
    const markersOf = (text: string): string =>
      JSON.stringify(findMarkerRegions(text).map(({ start, end }) => text.slice(start, end)));
    if (markersOf(resultContent) !== markersOf(content)) {
      skippedReasonsSet.add("ambiguous-link");
      resultContent = content;
      anyUpdated = false;
    }
  }

  return {
    newContent: resultContent,
    updated: anyUpdated,
    skippedReasons: Array.from(skippedReasonsSet),
  };
}
