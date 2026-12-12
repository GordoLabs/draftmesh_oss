// ---------------------------------------------------------------------------
// Word (.docx) preview renderer (issue #144) — the browser half of Word
// support, plugged into the #141 opaque-viewer renderer slot.
//
// FIDELITY TARGET IS READABLE, NOT PRINT-FAITHFUL. This is the "can I read
// what this says without leaving DraftMesh" surface; the Download button in
// the shell above is the print-faithful one. Headings, paragraphs, lists,
// tables, links, bold/italic and embedded images render. Everything mammoth
// cannot map — text boxes, charts, SmartArt, headers/footers, page geometry —
// degrades to its text or to nothing, and is COUNTED and STATED in a footer
// note rather than silently dropped. Nothing here throws: a document mammoth
// cannot open renders an explanatory panel pointing at Download. (The shell's
// PreviewBoundary would catch a throw, but a throw would show the generic "no
// preview" fallback, which is a worse answer than "this file is damaged".)
//
// SANITIZATION — READ BEFORE EDITING
// ----------------------------------
// mammoth hands back an HTML STRING built from bytes a stranger authored, so
// it is untrusted markup and is never handed to the DOM as markup:
//
//   html string
//     → hast        : rehype-parse, fragment mode (a spec-compliant parser,
//                     not a regex; the tree is inert — nothing is in a
//                     document, so no image loads and no script could run)
//     → sanitize    : rehype-sanitize against an ALLOWLIST (defaultSchema)
//     → React nodes : hast-util-to-jsx-runtime maps hast → JSX
//
// There is no `dangerouslySetInnerHTML` in this file and there must never be
// one: the sanitizer works on the tree, and the tree becomes React elements
// directly. The schema is `defaultSchema` — the same GitHub-comment-shaped
// allowlist `ui/comment-markdown.tsx` uses, and for the same reasons its
// header sets out — with exactly TWO deltas, both justified below. In
// particular `className` is NOT widened: an allowlisted class attribute would
// let an uploaded document paste this app's own Tailwind utilities (`fixed
// inset-0 z-50` is a full-viewport clickable overlay), which is a UI-redress
// hole, not a styling convenience. `script` and `style` can never be added to
// `tagNames` — `hast-util-to-jsx-runtime` reaches for innerHTML for exactly
// those two elements, and the allowlist dropping them is what makes that
// branch unreachable.
//
// The two deltas:
//
//  1. `protocols.src` gains `data`. mammoth's default image converter inlines
//     each embedded image as a `data:` URI read out of the document's OWN
//     bytes — no network fetch, which is the only way images can render under
//     the app's self-only CSP (`img-src 'self' data: blob:` allows it). Note
//     the allowlist still governs the TAG: a `data:` URI can only ever land on
//     an `img`'s `src`, never on an `a`'s `href` (whose protocol list is
//     untouched), so `data:text/html` navigation stays impossible.
//  2. `style` moves from unwrap to strip, so a `<style>` block's CSS source
//     does not end up on screen as visible prose. Identical to comment-markdown.
// ---------------------------------------------------------------------------

import { useEffect, useState } from "react";
import type { JSX } from "react";
import { Fragment, jsx, jsxs } from "react/jsx-runtime";
import type { Root as HastRoot } from "hast";
import mammoth from "mammoth";
import { unified } from "unified";
import rehypeParse from "rehype-parse";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import type { Options as SanitizeSchema } from "rehype-sanitize";
import { toJsxRuntime } from "hast-util-to-jsx-runtime";
import type { OpaqueRendererProps } from "../renderer-registry";

/** defaultSchema + the two deltas the header justifies. Built as a NEW object —
 * `defaultSchema` is a module singleton shared with every other consumer. */
const DOCX_SCHEMA: SanitizeSchema = {
  ...defaultSchema,
  strip: [...(defaultSchema.strip ?? []), "style"],
  protocols: {
    ...defaultSchema.protocols,
    src: [...(defaultSchema.protocols?.["src"] ?? []), "data"],
  },
};

const processor = unified().use(rehypeParse, { fragment: true }).use(rehypeSanitize, DOCX_SCHEMA);

/** Untrusted HTML string → sanitized React nodes. Never returns markup. */
export function renderSanitizedHtml(html: string): JSX.Element {
  const tree = processor.runSync(processor.parse(html)) as HastRoot;
  return toJsxRuntime(tree, { Fragment, jsx, jsxs });
}

/**
 * mammoth ships TWO unzip implementations and its package `browser` field
 * swaps between them: the browser one reads `input.arrayBuffer`, the Node one
 * reads `input.buffer`. Vite honours the browser field, so the shipped bundle
 * always takes the arrayBuffer door — but a Node-resolved copy (any Node test
 * runner) takes the other, and would otherwise reject every document with
 * "Could not find file in options".
 *
 * Handing it BOTH keys is not a test accommodation: each build reads only the
 * key it looks for and never sees the other, and both keys carry the same
 * bytes. `buffer` is a plain Uint8Array — mammoth passes it straight to
 * JSZip, which accepts one — so no Node `Buffer` is referenced in browser code.
 *
 * The cast is needed only because mammoth's own `Input` type is a union of
 * one-key objects, which makes an object carrying both an excess-property
 * error at the call site.
 */
function mammothInput(bytes: Uint8Array): Parameters<typeof mammoth.convertToHtml>[0] {
  // Copy first: `bytes` may be a window onto a larger pooled buffer, and
  // `.buffer` would hand mammoth everything around it.
  const copy = bytes.slice();
  return { arrayBuffer: copy.buffer as ArrayBuffer, buffer: copy } as unknown as Parameters<
    typeof mammoth.convertToHtml
  >[0];
}

type Converted =
  | { phase: "loading" }
  | { phase: "ready"; html: string; omissions: string[] }
  | { phase: "damaged" };

/**
 * mammoth's messages, reduced to the distinct human-readable omissions worth
 * stating. Word documents routinely produce the same warning once per
 * paragraph, so the list is de-duplicated and capped — the note exists to say
 * "something was left out", not to be a log.
 */
const MAX_STATED_OMISSIONS = 5;

function statedOmissions(messages: { type: string; message: string }[]): string[] {
  const seen: string[] = [];
  for (const message of messages) {
    if (typeof message.message !== "string" || message.message.length === 0) continue;
    if (seen.includes(message.message)) continue;
    seen.push(message.message);
    if (seen.length === MAX_STATED_OMISSIONS) break;
  }
  return seen;
}

/**
 * The preview. Conversion is async and cancellable: a superseded run (bytes
 * changed, or the view unmounted) drops its result rather than setting state
 * on a dead component.
 */
export default function DocxRenderer({ bytes }: OpaqueRendererProps): JSX.Element {
  const [state, setState] = useState<Converted>({ phase: "loading" });

  useEffect(() => {
    let live = true;
    setState({ phase: "loading" });
    mammoth
      .convertToHtml(mammothInput(bytes))
      .then((result) => {
        if (!live) return;
        setState({ phase: "ready", html: result.value, omissions: statedOmissions(result.messages) });
      })
      .catch(() => {
        // Corrupt zip, not-actually-a-docx, a part mammoth cannot read: a
        // stated dead end, never a throw and never bytes rendered as text.
        if (live) setState({ phase: "damaged" });
      });
    return () => {
      live = false;
    };
  }, [bytes]);

  if (state.phase === "loading") {
    return (
      <p data-dm-docx-loading className="text-sm text-zinc-500">
        Preparing preview…
      </p>
    );
  }

  if (state.phase === "damaged") {
    return (
      <div data-dm-docx-damaged role="status" className="text-sm text-zinc-700">
        <p className="font-medium">This Word document could not be previewed.</p>
        <p className="mt-1 text-zinc-500">
          It may be damaged, or saved in a format DraftMesh cannot read. Download it to open in
          Word.
        </p>
      </div>
    );
  }

  const isEmpty = state.html.trim().length === 0;

  return (
    <div data-dm-docx-preview>
      {isEmpty ? (
        <p data-dm-docx-empty className="text-sm text-zinc-500">
          This document has no text to preview.
        </p>
      ) : (
        <div data-dm-docx-body className="prose-dm">
          {renderSanitizedHtml(state.html)}
        </div>
      )}
      {state.omissions.length > 0 ? (
        <div
          data-dm-docx-omissions
          className="mt-6 border-t border-zinc-200 pt-3 text-xs text-zinc-500"
        >
          <p className="font-medium text-zinc-600">Some content was not shown in this preview:</p>
          <ul className="mt-1 list-disc pl-5">
            {state.omissions.map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
          <p className="mt-1">Download the file to see it in Word.</p>
        </div>
      ) : null}
    </div>
  );
}
