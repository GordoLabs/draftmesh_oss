// STORY-009: formatting toolbar for the "edit" DocMode (ProseMirror/Tiptap
// surface). TRUE-TOGGLE semantics (Google-Docs-familiar — persona: Dana):
// clicking Bold on already-bold text un-bolds it, re-applying a heading level
// converts back to paragraph, list toggles unwrap, and bullet<->ordered
// converts rather than nests.
//
// This is deliberately thin: Tiptap's own commands already implement the
// required semantics natively —
//   - toggleMark's isMarkActive() requires the mark to cover the WHOLE
//     selection to count as "active" (@tiptap/core/src/helpers/isMarkActive),
//     so a mixed bold/plain selection is treated as "not active" and one
//     click makes the ENTIRE selection bold (AC c) rather than the raw
//     ProseMirror-commands "present anywhere -> remove" behavior.
//   - toggleHeading's toggleNode() same-whole-selection-active check means
//     re-applying the current level converts back to paragraph, and setNode's
//     underlying setBlockType (prosemirror-commands) applies independently to
//     every block in a multi-block selection (AC d/h).
//   - toggleBulletList/toggleOrderedList share one toggleList() command whose
//     "change list type" branch rewrites the existing list's node type in
//     place (tr.setNodeMarkup) instead of wrapping/nesting a new list inside
//     it (AC e).
// This component supplies only the UI chrome, active-state wiring, the
// island/collapsed-selection guards specific to this projection, and the
// link URL entry affordance CM6's SelectionBubble doesn't need (Tiptap has no
// markdown-link-syntax concept of its own).
import { useEffect, useId, useRef, useState } from "react";
import type { ChangeEvent, JSX, KeyboardEvent, MouseEvent as ReactMouseEvent } from "react";
import type { Editor } from "@tiptap/core";
import { useEditorState } from "@tiptap/react";
import { NodeSelection } from "@tiptap/pm/state";

import { IMAGE_UPLOAD_ACCEPT, type ImageUploader } from "../../workspaces/asset-upload";
import { turnIntoCodeBlock } from "./pm-code-block-create";
import { uploadImagesIntoPm } from "./pm-image-upload";
import { LITERAL_AUTOLINK_UNLINK_TITLE, selectionHasLiteralAutolink } from "./pm-literal-autolink-edge";

/** Heading levels this toolbar exposes — a typical toolbar depth, not the full H1-H6 EDITABLE_KINDS supports (hand-typing "####" etc. still round-trips independently of this control). */
const HEADING_LEVELS = [1, 2, 3] as const;
type HeadingLevel = (typeof HEADING_LEVELS)[number];

/** Shared button styling, mirroring selection-bubble.tsx's bubble-toolbar button chrome for visual consistency with the rest of the editing chrome. */
const BUTTON_CLASSES =
  "rounded px-2 py-1 text-sm text-zinc-700 hover:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent";
const PRESSED_CLASSES = " bg-zinc-200";

// preventDefault on mousedown (not click) keeps DOM focus — and therefore the
// live PM selection — on the editor while a toolbar button is activated, so
// formatting commands operate on the selection that was showing when the
// button was pressed rather than whatever focusing the button would do to
// it. Same trick as selection-bubble.tsx's preserveEditorFocus. Deliberately
// NOT applied to the heading <select> below — preventing its own mousedown
// would block the native dropdown from opening.
function preserveEditorFocus(e: ReactMouseEvent): void {
  e.preventDefault();
}

/** Nodes formatting must never touch: an island (locked, unconvertible source) a not-yet-projected block (#1451 U1b; the view hydrates before the user interacts, this is the backstop) and the frontmatter atom (#1459). */
const UNFORMATTABLE = new Set(["opaqueBlock", "pendingBlock", "frontmatter"]);

/** True when the current selection is a NodeSelection over an island or pending block, or a range that touches one anywhere — those must never be offered formatting. */
function selectionTouchesIsland(editor: Editor): boolean {
  const { doc, selection } = editor.state;
  if (selection instanceof NodeSelection && UNFORMATTABLE.has(selection.node.type.name)) {
    return true;
  }
  let touches = false;
  doc.nodesBetween(selection.from, selection.to, (node) => {
    if (touches) return false;
    if (UNFORMATTABLE.has(node.type.name)) {
      touches = true;
      return false;
    }
    return true;
  });
  return touches;
}

/**
 * #1458: true when the selection sits in, or runs into, a code block. Code
 * holds no formatting marks and is not converted to a heading or a list from
 * the toolbar, so those controls are off there.
 */
function selectionTouchesCodeBlock(editor: Editor): boolean {
  const { from, to, $from, $to } = editor.state.selection;
  if ($from.parent.type.name === "codeBlock" || $to.parent.type.name === "codeBlock") return true;
  let touches = false;
  editor.state.doc.nodesBetween(from, to, (node) => {
    if (touches) return false;
    if (node.type.name === "codeBlock") touches = true;
    return !touches;
  });
  return touches;
}

interface ToolbarSnapshot {
  editable: boolean;
  collapsed: boolean;
  islandTouched: boolean;
  /** #1458: the selection is in (or runs into) a code block. */
  codeTouched: boolean;
  bold: boolean;
  italic: boolean;
  link: boolean;
  /** #1456: the selection touches a GFM autolink literal, which cannot be unlinked (`selectionHasLiteralAutolink`). */
  literalLink: boolean;
  /** 0 means "no single heading level covers the whole selection" — paragraph, or a mixed multi-block selection. */
  headingLevel: HeadingLevel | 0;
  bulletList: boolean;
  orderedList: boolean;
  /** #1485: the selection's paragraph can become a code block (pm-code-block-create.ts `turnIntoCodeBlock`). */
  canCodeBlock: boolean;
}

/** Rendered when there is no live editor yet — every control shows disabled/neutral, nothing stale-active. */
const EMPTY_SNAPSHOT: ToolbarSnapshot = {
  editable: false,
  collapsed: true,
  islandTouched: false,
  codeTouched: false,
  bold: false,
  italic: false,
  link: false,
  literalLink: false,
  headingLevel: 0,
  bulletList: false,
  orderedList: false,
  canCodeBlock: false,
};

function computeSnapshot(editor: Editor): ToolbarSnapshot {
  const { selection } = editor.state;
  // A NodeSelection (e.g. over an opaqueBlock) has from !== to but isn't a
  // "text range" collapse candidate — treated as non-collapsed here, since
  // its own islandTouched check is what disables everything for it anyway.
  const collapsed = selection.from === selection.to;

  let headingLevel: HeadingLevel | 0 = 0;
  for (const level of HEADING_LEVELS) {
    if (editor.isActive("heading", { level })) {
      headingLevel = level;
      break;
    }
  }

  return {
    editable: editor.isEditable,
    collapsed,
    islandTouched: selectionTouchesIsland(editor),
    codeTouched: selectionTouchesCodeBlock(editor),
    bold: editor.isActive("bold"),
    italic: editor.isActive("italic"),
    link: editor.isActive("link"),
    literalLink: selectionHasLiteralAutolink(editor.state),
    headingLevel,
    bulletList: editor.isActive("bulletList"),
    orderedList: editor.isActive("orderedList"),
    canCodeBlock: turnIntoCodeBlock(editor.state),
  };
}

export interface ProseToolbarProps {
  /** The live Tiptap editor instance (PmEditorHandle.editor), or null before mount/after destroy. */
  editor: Editor | null;
  /** Caller-imposed lock (document-view.tsx: `markerAdopt.editingLocked || !canModify`) — ANDed with the editor's own `isEditable`. */
  disabled?: boolean;
  /**
   * Issue #473: uploads a picked image next to the document. When provided,
   * an "Image" button opens a file picker and inserts the uploaded image at
   * the caret (same path as paste/drop — pm-image-upload.ts). Omitted: no
   * button.
   */
  imageUpload?: ImageUploader | null;
  /** Issue #473: a failed image upload's user-facing message. */
  onImageUploadError?: (message: string) => void;
}

export function ProseToolbar(props: ProseToolbarProps): JSX.Element {
  const { editor, disabled = false, imageUpload, onImageUploadError } = props;
  const imageInputRef = useRef<HTMLInputElement>(null);

  // Recomputed on every editor transaction (selection moves, doc edits, ...)
  // — cheap, no document scans beyond the current selection's own range.
  const snapshot: ToolbarSnapshot =
    useEditorState({
      editor,
      selector: ({ editor: snapshotEditor }) =>
        snapshotEditor ? computeSnapshot(snapshotEditor) : EMPTY_SNAPSHOT,
    }) ?? EMPTY_SNAPSHOT;

  const globalDisabled = disabled || editor === null || !snapshot.editable;
  // Bold/Italic/Link: CM6-parity — no "sticky mark at cursor" behavior, so a
  // collapsed selection (nothing to wrap) is a no-op, not a stored-mark toggle.
  const inlineMarkDisabled = globalDisabled || snapshot.collapsed || snapshot.islandTouched || snapshot.codeTouched;
  // #1456: over a GFM autolink literal the Link button would unlink it, which
  // Markdown cannot write (a bare web address is always a link).
  const unlinkLiteral = snapshot.link && snapshot.literalLink;
  const linkDisabled = inlineMarkDisabled || unlinkLiteral;
  // Heading/list: block-scoped, so a collapsed cursor is enough to act on the
  // current block — only the global lock and island guard apply.
  const blockControlDisabled = globalDisabled || snapshot.islandTouched || snapshot.codeTouched;

  const [linkPanelOpen, setLinkPanelOpen] = useState(false);
  const [linkUrl, setLinkUrl] = useState("");

  // Defensive close: if the selection changes underneath an open URL panel
  // (island now touched, selection collapsed, lock engaged, editor swapped
  // out) the panel must not linger showing a stale affordance over content it
  // no longer applies to.
  useEffect(() => {
    if (inlineMarkDisabled) {
      setLinkPanelOpen(false);
      setLinkUrl("");
    }
  }, [inlineMarkDisabled]);

  const headingSelectId = useId();

  function toggleBoldClick(): void {
    // Self-guard (same discipline as editor-state.ts's toggleBold/etc.):
    // never trust only the DOM `disabled` attribute — a stray programmatic
    // call must no-op too, not silently mutate a locked/collapsed selection.
    if (inlineMarkDisabled || editor === null) return;
    editor.chain().focus().toggleBold().run();
  }

  function toggleItalicClick(): void {
    if (inlineMarkDisabled || editor === null) return;
    editor.chain().focus().toggleItalic().run();
  }

  function handleHeadingChange(e: ChangeEvent<HTMLSelectElement>): void {
    if (blockControlDisabled || editor === null) return;
    const value = e.target.value;
    if (value === "") {
      // toggleHeading's own "re-apply the active level -> paragraph" toggle
      // has no equivalent for "go to paragraph from ANY heading level" via a
      // single command, so the Paragraph option sets it explicitly.
      editor.chain().focus().setParagraph().run();
      return;
    }
    const level = Number(value);
    if (level !== 1 && level !== 2 && level !== 3) return; // only these ever appear as options below
    // toggleHeading (not setHeading): re-selecting the CURRENTLY active level
    // converts back to paragraph rather than re-asserting it (AC d).
    editor.chain().focus().toggleHeading({ level }).run();
  }

  function toggleBulletListClick(): void {
    if (blockControlDisabled || editor === null) return;
    editor.chain().focus().toggleBulletList().run();
  }

  function toggleOrderedListClick(): void {
    if (blockControlDisabled || editor === null) return;
    editor.chain().focus().toggleOrderedList().run();
  }

  // #1485: creates only (a code block is never turned back into prose from
  // here: pm-code-block.ts `codeBlockJoinGuard` refuses the retype), and only
  // from a top-level paragraph that holds nothing code would drop.
  const codeBlockDisabled = blockControlDisabled || !snapshot.canCodeBlock;

  function codeBlockClick(): void {
    if (codeBlockDisabled || editor === null) return;
    editor
      .chain()
      .focus()
      .command(({ state, dispatch }) => turnIntoCodeBlock(state, dispatch))
      .run();
  }

  function handleLinkButtonClick(): void {
    if (linkDisabled || editor === null) return;
    if (snapshot.link) {
      // Selection is already (wholly) a link — true-unwrap immediately, no
      // panel needed.
      editor.chain().focus().unsetLink().run();
      return;
    }
    setLinkUrl("");
    setLinkPanelOpen(true);
  }

  function confirmLink(): void {
    if (editor === null) return;
    const href = linkUrl.trim();
    if (href.length === 0) return; // minimal validation: require a non-empty destination
    // The selection that summoned the panel is still ProseMirror's current
    // `state.selection` — losing DOM focus to the URL <input> doesn't touch
    // it (only a dispatched transaction would), so this applies to exactly
    // the text the user selected before opening the panel.
    editor.chain().focus().setLink({ href }).run();
    setLinkPanelOpen(false);
    setLinkUrl("");
  }

  // Images insert inline at the caret — an island can't hold one, so the same
  // island guard as the block controls applies.
  const imageDisabled = blockControlDisabled || imageUpload == null;

  function handleImageButtonClick(): void {
    if (imageDisabled) return;
    imageInputRef.current?.click();
  }

  function handleImageFilesChosen(e: ChangeEvent<HTMLInputElement>): void {
    const input = e.target;
    const files = input.files === null ? [] : Array.from(input.files);
    // Reset so picking the same file again still fires `change`.
    input.value = "";
    if (files.length === 0 || imageDisabled || editor === null || imageUpload == null) return;
    if (editor.isDestroyed) return;
    void uploadImagesIntoPm(
      editor.view,
      files,
      editor.state.selection.from,
      imageUpload,
      onImageUploadError
    );
  }

  function cancelLinkPanel(): void {
    setLinkPanelOpen(false);
    setLinkUrl("");
  }

  function handleLinkInputKeyDown(e: KeyboardEvent<HTMLInputElement>): void {
    if (e.key === "Escape") {
      e.preventDefault();
      cancelLinkPanel();
    } else if (e.key === "Enter") {
      e.preventDefault();
      confirmLink();
    }
  }

  return (
    <div
      role="toolbar"
      aria-label="Formatting"
      data-dm-prose-toolbar
      // Pinned under the 48px sticky doc header bar (`top-12`) so the controls
      // stay in reach while a long document scrolls inside `data-dm-doc-scroll`.
      // bg-zinc-50 is opaque, so prose scrolls cleanly beneath it. z-20 keeps
      // it under the card's z-40 floating menus: the Comment/Ask menu opens
      // 40px above the selection, so for a line just under the toolbar it
      // must paint over the toolbar, never be hidden behind it.
      className="sticky top-12 z-20 mb-2 flex flex-wrap items-center gap-1 rounded-md border border-zinc-200 bg-zinc-50 px-2 py-1"
    >
      <button
        type="button"
        aria-label="Bold"
        aria-pressed={snapshot.bold}
        disabled={inlineMarkDisabled}
        onMouseDown={preserveEditorFocus}
        onClick={toggleBoldClick}
        className={BUTTON_CLASSES + " font-bold" + (snapshot.bold ? PRESSED_CLASSES : "")}
      >
        B
      </button>
      <button
        type="button"
        aria-label="Italic"
        aria-pressed={snapshot.italic}
        disabled={inlineMarkDisabled}
        onMouseDown={preserveEditorFocus}
        onClick={toggleItalicClick}
        className={BUTTON_CLASSES + " italic" + (snapshot.italic ? PRESSED_CLASSES : "")}
      >
        I
      </button>

      <label htmlFor={headingSelectId} className="sr-only">
        Heading level
      </label>
      <select
        id={headingSelectId}
        aria-label="Heading level"
        disabled={blockControlDisabled}
        value={snapshot.headingLevel === 0 ? "" : String(snapshot.headingLevel)}
        onChange={handleHeadingChange}
        className="rounded border border-zinc-300 bg-white px-1 py-1 text-sm text-zinc-700 disabled:cursor-not-allowed disabled:opacity-40"
      >
        <option value="">Paragraph</option>
        <option value="1">Heading 1</option>
        <option value="2">Heading 2</option>
        <option value="3">Heading 3</option>
      </select>

      <button
        type="button"
        aria-label="Bullet list"
        aria-pressed={snapshot.bulletList}
        disabled={blockControlDisabled}
        onMouseDown={preserveEditorFocus}
        onClick={toggleBulletListClick}
        className={BUTTON_CLASSES + (snapshot.bulletList ? PRESSED_CLASSES : "")}
      >
        • List
      </button>
      <button
        type="button"
        aria-label="Ordered list"
        aria-pressed={snapshot.orderedList}
        disabled={blockControlDisabled}
        onMouseDown={preserveEditorFocus}
        onClick={toggleOrderedListClick}
        className={BUTTON_CLASSES + (snapshot.orderedList ? PRESSED_CLASSES : "")}
      >
        1. List
      </button>
      <button
        type="button"
        aria-label="Code block"
        title="Code block"
        disabled={codeBlockDisabled}
        onMouseDown={preserveEditorFocus}
        onClick={codeBlockClick}
        className={BUTTON_CLASSES + " font-mono"}
      >
        {"</>"}
      </button>

      <button
        type="button"
        aria-label="Link"
        aria-pressed={snapshot.link}
        disabled={linkDisabled}
        title={unlinkLiteral ? LITERAL_AUTOLINK_UNLINK_TITLE : undefined}
        onMouseDown={preserveEditorFocus}
        onClick={handleLinkButtonClick}
        className={BUTTON_CLASSES + (snapshot.link ? PRESSED_CLASSES : "")}
      >
        🔗
      </button>

      {imageUpload !== undefined ? (
        <>
          <button
            type="button"
            aria-label="Insert image"
            title="Insert image"
            disabled={imageDisabled}
            onMouseDown={preserveEditorFocus}
            onClick={handleImageButtonClick}
            className={BUTTON_CLASSES}
          >
            Image
          </button>
          <input
            ref={imageInputRef}
            type="file"
            accept={IMAGE_UPLOAD_ACCEPT}
            hidden
            tabIndex={-1}
            aria-hidden="true"
            data-dm-image-upload-input
            onChange={handleImageFilesChosen}
          />
        </>
      ) : null}

      {linkPanelOpen ? (
        <span className="inline-flex items-center gap-1">
          <input
            type="text"
            aria-label="Link URL"
            value={linkUrl}
            onChange={(e) => setLinkUrl(e.target.value)}
            onKeyDown={handleLinkInputKeyDown}
            onBlur={cancelLinkPanel}
            placeholder="https://…"
            className="w-40 rounded border border-zinc-300 px-1 py-1 text-sm text-zinc-700"
          />
          <button
            type="button"
            aria-label="Confirm link"
            onMouseDown={preserveEditorFocus}
            onClick={confirmLink}
            className={BUTTON_CLASSES}
          >
            Add
          </button>
        </span>
      ) : null}
    </div>
  );
}
