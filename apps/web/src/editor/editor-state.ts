import { Compartment, EditorState } from "@codemirror/state";
import { EditorView, ViewPlugin } from "@codemirror/view";
import { keymap } from "@codemirror/view";
import { history, historyKeymap, defaultKeymap } from "@codemirror/commands";
import type { DocFormat } from "@draftmesh/contracts";
import { syntaxHighlighting, defaultHighlightStyle } from "@codemirror/language";
import { codeImageUpload, type CodeImageUploadConfig } from "./code-image-upload";

/**
 * Review iteration 1 (marker-byte divergence fix): a `Compartment` so
 * `readOnly` can be toggled AFTER mount without destroying/remounting the
 * `EditorView` (a plain `EditorState.readOnly.of(...)` extension is fixed at
 * creation time). This is what lets `setEditorLocked` below lock editing
 * while a marker op (add/reply/resolve) is in flight and while its
 * daemon-canonical bytes are being adopted into the buffer, without losing
 * the live `EditorView` instance, its undo history, or scroll position.
 *
 * A single module-level `Compartment` instance is safe to share across many
 * independent `EditorView`s: a `Compartment` is only ever used as a lookup
 * key into ONE particular `EditorState`'s own config — dispatching a
 * `reconfigure` effect to view A never touches view B's state, even if both
 * states were built with the same `Compartment` object. This is the standard
 * CM6 idiom for a reusable toggle-able facet.
 */
const readOnlyCompartment = new Compartment();

/** Extension pair for a given `readOnly` value — kept as one function so the
 *  creation-time config and `setEditorLocked`'s reconfigure never drift. */
function readOnlyExtensions(readOnly: boolean) {
  return [EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)];
}

/**
 * Dynamically lock/unlock editing on an already-mounted `EditorView` — the
 * "or equivalent" to a readOnly prop from the editor-rebuild review's
 * BLOCKING fix: while a marker op is posting, and while its response's
 * canonical content is being adopted into the buffer (see
 * `annotation-controller.ts`'s `adoptCanonicalContent`), the buffer must not
 * accept new edits, or the daemon's re-anchored/relocated bytes could be
 * adopted into a doc that has since shifted out from under them. Reconfigures
 * the `readOnlyCompartment` slot in place — the view, its undo history, and
 * scroll position are all preserved (unlike remounting on a prop change).
 */
export function setEditorLocked(view: EditorView, locked: boolean): void {
  view.dispatch({ effects: readOnlyCompartment.reconfigure(readOnlyExtensions(locked)) });
}

/** Issue #473: the code surface's handlers. */
interface SurfaceHandlers {
  /** Issue #473: image paste/drop upload for the markdown CODE surface only. */
  imageUpload?: CodeImageUploadConfig;
}

const languageCompartment = new Compartment();
const languageLifetime = ViewPlugin.fromClass(class {
  active = true;
  destroy() { this.active = false; }
});

/** Load secondary language parsers only for documents that need them.
 * Reconfiguring a compartment keeps the live buffer, selection, history,
 * read-only state and EditorView instance intact. */
export async function loadEditorLanguage(view: EditorView, format: DocFormat): Promise<void> {
  if (format !== "markdown" && format !== "html" && format !== "json" && format !== "gref") return;
  const lifetime = view.plugin(languageLifetime);
  if (lifetime === null || !lifetime.active) return;
  try {
    const extension = format === "html"
      ? (await import("@codemirror/lang-html")).html()
      : format === "json" || format === "gref"
        ? (await import("@codemirror/lang-json")).json()
        : (await import("@codemirror/lang-markdown")).markdown();
    if (lifetime.active) {
      view.dispatch({ effects: languageCompartment.reconfigure(extension) });
    }
  } catch {
    // Highlighting is optional; a failed lazy download must not lose editing.
  }
}

/** Mod-b/Mod-i formatting — code view only (P1-1: the bubble toolbar and
 *  this keymap both only make sense where raw markdown bytes are actually
 *  editable). */
const formattingKeymap = keymap.of([
  { key: "Mod-b", run: (v) => toggleBold(v) },
  { key: "Mod-i", run: (v) => toggleItalic(v) },
]);

/** The code surface's extension list for a format. #1461 U5.5: CodeMirror is
 *  mounted only where it is the document's model — markdown Code, and every
 *  non-markdown document — so this is the one surface config there is (the
 *  bare "hidden" buffer behind ProseMirror is gone). */
function surfaceExtensions(handlers: SurfaceHandlers, format: DocFormat = "markdown") {
  // HTML docs: the code surface gets HTML syntax highlighting and NO markdown
  // formatting keymap (Mod-b/Mod-i insert markdown delimiters, which are just
  // literal text in an HTML document).
  // JSON docs: JSON highlighting, no markdown formatting keymap (Mod-b/Mod-i
  // would insert literal asterisks into data). View mode for JSON is the
  // JsonTreeView in document-view.tsx.
  // Google reference docs: the payload is a one-object JSON string, so Code
  // view gets the same JSON config as json docs (view mode is the reference
  // card in document-view.tsx).
  if (format === "json" || format === "gref") {
    return [syntaxHighlighting(defaultHighlightStyle)];
  }
  if (format === "html") {
    return [syntaxHighlighting(defaultHighlightStyle)];
  }
  // Script documents are literal source, not markdown prose. DraftMesh does
  // not execute them, and neither surface may run the markdown parser or add
  // markdown formatting commands. Syntax packages can be registered later;
  // the safe floor is an ordinary CodeMirror text buffer.
  if (format === "python" || format === "shell" || format === "css" || format === "javascript") {
    return [syntaxHighlighting(defaultHighlightStyle)];
  }
  return [
    syntaxHighlighting(defaultHighlightStyle),
    formattingKeymap,
    // Issue #473: only where raw markdown is editable, and only when the
    // host supplied an uploader. The handler itself re-checks readOnly.
    ...(handlers.imageUpload !== undefined ? [codeImageUpload(handlers.imageUpload)] : []),
  ];
}

export function docString(view: EditorView): string {
  return view.state.doc.toString();
}

/** Toggle **bold** around the primary selection. Byte-level; no serialization. */
export function toggleBold(view: EditorView): boolean {
  // EditorState.readOnly only gates user-input/commands that check it — a
  // programmatic dispatch would still mutate the buffer, so formatting must
  // self-guard (protects both read/comment mode, ENH-3e, and the
  // marker-adoption editing lock).
  if (view.state.readOnly) return false;
  const { from, to } = view.state.selection.main;
  if (from === to) return false;
  const doc = view.state.doc.toString();
  const before = doc.slice(Math.max(0, from - 2), from);
  const after = doc.slice(to, to + 2);
  if (before === "**" && after === "**") {
    view.dispatch({
      changes: [
        { from: from - 2, to, insert: doc.slice(from, to) },
        { from: to, to: to + 2, insert: "" },
      ],
      selection: { anchor: from - 2, head: to - 2 },
    });
    return true;
  }
  view.dispatch({
    changes: [
      { from, insert: "**" },
      { from: to, insert: "**" },
    ],
    selection: { anchor: from + 2, head: to + 2 },
  });
  return true;
}

/**
 * Toggle *italic* around the primary selection by counting delimiter stars
 * rather than string-matching, so it composes correctly with toggleBold:
 * `**bold**` selection -> `***bold+italic***`; `***both***` selection back
 * down to `**bold**`; plain selection -> `*italic*` -> plain. (1 star =
 * italic, 2 = bold only, 3 = bold+italic.)
 */
export function toggleItalic(view: EditorView): boolean {
  // EditorState.readOnly only gates user-input/commands that check it — a
  // programmatic dispatch would still mutate the buffer, so formatting must
  // self-guard (protects both read/comment mode, ENH-3e, and the
  // marker-adoption editing lock).
  if (view.state.readOnly) return false;
  const { from, to } = view.state.selection.main;
  if (from === to) return false;
  const doc = view.state.doc.toString();

  let starsBefore = 0;
  while (starsBefore < 3 && doc.charAt(from - 1 - starsBefore) === "*") starsBefore++;
  let starsAfter = 0;
  while (starsAfter < 3 && doc.charAt(to + starsAfter) === "*") starsAfter++;

  const italicPresent = starsBefore % 2 === 1 && starsAfter % 2 === 1;

  if (italicPresent) {
    view.dispatch({
      changes: [
        { from: from - 1, to: from, insert: "" },
        { from: to, to: to + 1, insert: "" },
      ],
      selection: { anchor: from - 1, head: to - 1 },
    });
    return true;
  }
  view.dispatch({
    changes: [
      { from, insert: "*" },
      { from: to, insert: "*" },
    ],
    selection: { anchor: from + 1, head: to + 1 },
  });
  return true;
}

/** Toggle `inline code` around the primary selection. Byte-level; no serialization. */
export function toggleInlineCode(view: EditorView): boolean {
  // EditorState.readOnly only gates user-input/commands that check it — a
  // programmatic dispatch would still mutate the buffer, so formatting must
  // self-guard (protects both read/comment mode, ENH-3e, and the
  // marker-adoption editing lock).
  if (view.state.readOnly) return false;
  const { from, to } = view.state.selection.main;
  if (from === to) return false;
  const doc = view.state.doc.toString();
  const before = doc.slice(Math.max(0, from - 1), from);
  const after = doc.slice(to, to + 1);
  if (before === "`" && after === "`") {
    view.dispatch({
      changes: [
        { from: from - 1, to, insert: doc.slice(from, to) },
        { from: to, to: to + 1, insert: "" },
      ],
      selection: { anchor: from - 1, head: to - 1 },
    });
    return true;
  }
  view.dispatch({
    changes: [
      { from, insert: "`" },
      { from: to, insert: "`" },
    ],
    selection: { anchor: from + 1, head: to + 1 },
  });
  return true;
}

/**
 * Wrap or unwrap the primary selection as a markdown link.
 *
 * Wrap: selection "text" -> "[text](url)", with the literal "url" placeholder
 * selected so the very next keystroke overtypes it with the real destination.
 *
 * Unwrap: if the selection is already exactly the text of an existing
 * markdown link — immediately preceded by "[" and immediately followed by
 * "](" then a closing ")" before any newline — strips the "[" and "](...)"
 * wrapper back down to plain text.
 */
export function insertLink(view: EditorView): boolean {
  // EditorState.readOnly only gates user-input/commands that check it — a
  // programmatic dispatch would still mutate the buffer, so formatting must
  // self-guard (protects both read/comment mode, ENH-3e, and the
  // marker-adoption editing lock).
  if (view.state.readOnly) return false;
  const { from, to } = view.state.selection.main;
  if (from === to) return false;
  const doc = view.state.doc.toString();

  if (doc.charAt(from - 1) === "[" && doc.slice(to, to + 2) === "](") {
    const rest = doc.slice(to + 2);
    const closeIdx = rest.indexOf(")");
    const newlineIdx = rest.indexOf("\n");
    if (closeIdx !== -1 && (newlineIdx === -1 || closeIdx < newlineIdx)) {
      const closeParen = to + 2 + closeIdx;
      view.dispatch({
        changes: [
          { from: from - 1, to: from, insert: "" },
          { from: to, to: closeParen + 1, insert: "" },
        ],
        selection: { anchor: from - 1, head: to - 1 },
      });
      return true;
    }
  }

  view.dispatch({
    changes: [
      { from, insert: "[" },
      { from: to, insert: "](url)" },
    ],
    selection: { anchor: to + 3, head: to + 6 },
  });
  return true;
}

export interface CreateEditorStateOptions {
  /**
   * Initial value loaded into the `readOnlyCompartment` at creation time: when
   * true, the CM `EditorState.readOnly` facet is set and `EditorView.editable`
   * is turned off, so `contentDOM` reports `contenteditable="false"` and
   * rejects user-input transactions. This is only the starting value — call
   * `setEditorLocked` to toggle it afterward on an already-mounted view (e.g.
   * while a marker op is in flight; see `setEditorLocked`'s doc comment).
   */
  readOnly?: boolean;
  /**
   * WEB-019 lifecycle-edge force-save: fired via CM6's own `domEventHandlers`
   * (a real DOM listener on `contentDOM`), NOT React's synthetic `onBlur` —
   * `fireEvent.blur(el)` in tests dispatches a native, non-bubbling `blur`
   * event that only a listener attached directly to that element will see.
   */
  onBlur?: () => void;
  /** The document's format (see `docFormatForPath`); defaults to "markdown".
   *  Mount-time only — the view is remounted when the document changes. */
  format?: DocFormat;
  /** ENH-3e: fired whenever the main selection may have changed (selectionSet
   *  or docChanged) — consumed by the selection bubble toolbar (see
   *  `ui/selection-bubble.tsx`). */
  onSelectionChange?: (range: { from: number; to: number }) => void;
  /** Issue #473: upload a pasted/dropped image file in the markdown Code
   *  surface and insert its markdown (see code-image-upload.ts). Omitted: paste
   *  and drop behave exactly as before. */
  imageUpload?: CodeImageUploadConfig;
}

export function createEditorState(
  doc: string,
  onDocChange: (doc: string) => void,
  options?: CreateEditorStateOptions
): EditorState {
  const format = options?.format ?? "markdown";
  const handlers: SurfaceHandlers = {
    imageUpload: options?.imageUpload,
  };
  return EditorState.create({
    doc,
    extensions: [
      history(),
      keymap.of([...defaultKeymap, ...historyKeymap]),
      // Soft-wrap long lines. Without this CM6 defaults `.cm-content` to
      // `white-space: pre`, so a code-view line runs off-screen horizontally.
      EditorView.lineWrapping,
      // CodeMirror normally recognizes CRLF and lone CR as line separators
      // and serializes every line break through its configured separator.
      // Scripts are byte-preserving text documents, so that default would
      // silently normalize mixed endings as soon as the buffer is created.
      // Recognize LF only: CR bytes remain ordinary document content, making
      // `doc.toString()` (and every onDocChange save) reproduce LF, CRLF and
      // lone-CR input exactly.
      ...(format === "python" || format === "shell" || format === "css" || format === "javascript"
        ? [EditorState.lineSeparator.of("\n")]
        : []),
      languageLifetime,
      languageCompartment.of([]),
      surfaceExtensions(handlers, format),
      readOnlyCompartment.of(readOnlyExtensions(options?.readOnly ?? false)),
      EditorView.domEventHandlers({
        blur: () => {
          options?.onBlur?.();
          return false;
        },
      }),
      EditorView.updateListener.of((u) => {
        if (u.docChanged) onDocChange(u.state.doc.toString());
        if (u.selectionSet || u.docChanged) {
          const { from, to } = u.state.selection.main;
          options?.onSelectionChange?.({ from, to });
        }
      }),
    ],
  });
}
