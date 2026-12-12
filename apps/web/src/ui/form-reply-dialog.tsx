// FormReplyDialog — WEB-012: "Form reply" comment→agent handoff modal.
//
// Bundles the open document's comments into a structured, editable, copyable
// plain-text prompt. Scope toggle: "my comments" vs "all open comments".
//
// Invariants:
// - Read-only over already-loaded comments (WEB-006/011): building and
//   editing the prompt makes NO network call.
// - Comment/quote/reply text is rendered as React text nodes only —
//   never dangerouslySetInnerHTML. The generated prompt is plain text; the
//   textarea executes no HTML.
// - Copy writes to navigator.clipboard.writeText. On failure (unavailable
//   or denied) falls back to textarea.select() + a manual-copy hint.
// - The prompt leaves the dialog only on an explicit Copy. Nothing is
//   transmitted while editing.
// - Empty scope → empty state + disabled Copy. No empty/garbage prompt.
// - Many comments → all included. No silent truncation.
// - Missing optional fields (anchor, author, replies) render gracefully.
// - Focus-trapped modal: Tab cycles through interactive elements; Esc and
//   click-outside close the dialog. First focus is the textarea (or the
//   scope toggle when the document text area is absent / empty state).
// - aria-live announcement on copy confirmation.
// - Telemetry: open count, scope change, copy outcome. NO content in tags.
//
// Props:
//   markers          — the document's already-loaded Annotation[] (all, incl. orphaned).
//   docPath          — the document's file path (used in the prompt heading only).
//   ws               — opaque workspace id (for telemetry).
//   currentPrincipal — resolved principal for "mine" scope filtering (IDENT-004).
//                      When null/absent, "mine" scope is empty + shows no-identity note.
//   localAuthor      — legacy author string; used as a fallback when currentPrincipal
//                      is not provided (backward compat for markers without principalId).
//   telemetry        — optional Telemetry instance.
//   onClose          — called when the dialog should close (Esc / click-outside).

import type { JSX } from "react";
import { useState, useEffect, useRef, useCallback } from "react";
import type { Annotation } from "@draftmesh/contracts";
import type { Telemetry } from "../connection/telemetry";
import type { CurrentPrincipal } from "../workspaces/identity-store";
import { bucketDocCount } from "../connection/telemetry";
import type { HandoffScope } from "../workspaces/handoff-prompt";
import { filterInScope, buildHandoffPrompt } from "../workspaces/handoff-prompt";

// ---------------------------------------------------------------------------
// Focus trap helpers — keep focus inside the modal while it is open.
// ---------------------------------------------------------------------------

/** All interactive elements that can receive keyboard focus. */
const FOCUSABLE_SELECTORS =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

function getFocusable(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTORS));
}

// ---------------------------------------------------------------------------
// Empty state copy
// ---------------------------------------------------------------------------

function EmptyStateBody(props: { scope: HandoffScope; principalAvailable: boolean }): JSX.Element {
  if (props.scope === "mine") {
    if (!props.principalAvailable) {
      // Degraded no-identity state: explained, never silently empty.
      return (
        <p className="text-sm text-zinc-600">
          Sign in or set your identity to filter by your comments. Switch to{" "}
          <span className="font-medium">All open comments</span> to see all
          annotations on this document.
        </p>
      );
    }
    // Honest empty state: principal exists but no matching open comments.
    return (
      <p className="text-sm text-zinc-600">
        You have no open comments here. Select text or hover a block to leave a
        comment.
      </p>
    );
  }
  return (
    <p className="text-sm text-zinc-600">
      There are no open comments on this document. Once comments are added they
      will appear here for export.
    </p>
  );
}

// ---------------------------------------------------------------------------
// Main component
// ---------------------------------------------------------------------------

export function FormReplyDialog(props: {
  markers: Annotation[];
  docPath: string;
  ws: string;
  /**
   * IDENT-004: resolved local principal. Used for principalId-first "mine"
   * scope filtering. When null, "mine" scope returns [] and shows the
   * degraded "identity needed" state.
   */
  currentPrincipal?: CurrentPrincipal | null;
  /**
   * Legacy author string — used as a backward-compat fallback when
   * currentPrincipal is not provided (e.g. callers that haven't threaded
   * identity yet). When currentPrincipal is present it always takes
   * precedence. For markers without a principalId, displayName === localAuthor
   * is the legacy string-match path inside isOwnMarker.
   */
  localAuthor?: string | null;
  telemetry?: Telemetry;
  onClose: () => void;
}): JSX.Element {
  const { markers, docPath, ws, telemetry, onClose } = props;

  // IDENT-004: prefer currentPrincipal; fall back to a synthetic principal
  // built from localAuthor so that callers that haven't threaded identity yet
  // still get author-string matching for legacy markers (no principalId).
  // principalId intentionally left as empty string so it never accidentally
  // matches a marker's principalId — only the author-string path fires.
  const effectivePrincipal: CurrentPrincipal | null =
    props.currentPrincipal != null
      ? props.currentPrincipal
      : props.localAuthor != null
        ? {
            principalId: "",
            displayName: props.localAuthor,
            email: null,
            principalKind: "user" as const,
          }
        : null;

  // Scope state: "mine" (default) | "all_open".
  const [scope, setScope] = useState<HandoffScope>("mine");

  // Copy confirmation message (aria-live).
  const [copyMessage, setCopyMessage] = useState<string>("");
  // Fallback hint when clipboard API is unavailable/denied.
  const [showFallbackHint, setShowFallbackHint] = useState(false);

  // Refs for focus management.
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  // Derived: the in-scope annotations and built prompt.
  const inScope = filterInScope(markers, scope, effectivePrincipal);
  const promptText = buildHandoffPrompt(inScope, docPath, scope);
  const hasContent = promptText !== null;

  // WEB-012: the textarea is user-owned once generated. We seed an editable
  // local draft from the generated prompt and re-seed whenever the generated
  // text changes (scope switch / markers change). Between re-seeds the user
  // owns the buffer — value + onChange are wired to this draft so keystrokes
  // persist. Copy reads `draft` (the current edited text), NOT `promptText`.
  const [draft, setDraft] = useState<string>(promptText ?? "");
  // Track the last generated text so we re-seed only when generation changes,
  // never clobbering user edits on unrelated re-renders.
  const lastGeneratedRef = useRef<string | null>(promptText);
  useEffect(() => {
    if (promptText !== lastGeneratedRef.current) {
      lastGeneratedRef.current = promptText;
      setDraft(promptText ?? "");
    }
  }, [promptText]);

  // ---------------------------------------------------------------------------
  // Emit open telemetry once on mount.
  // ---------------------------------------------------------------------------
  useEffect(() => {
    telemetry?.emit("web.handoff.open", { ws });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ---------------------------------------------------------------------------
  // Focus management: trap focus inside the dialog; restore on close.
  // ---------------------------------------------------------------------------
  useEffect(() => {
    // Remember what was focused before the dialog opened.
    previousFocusRef.current = document.activeElement as HTMLElement | null;

    // Set initial focus to the textarea if it exists (has content), otherwise
    // the first focusable element in the dialog (the scope toggle).
    requestAnimationFrame(() => {
      if (textareaRef.current) {
        textareaRef.current.focus();
      } else {
        const dialog = dialogRef.current;
        if (dialog) {
          const first = getFocusable(dialog)[0];
          first?.focus();
        }
      }
    });

    return () => {
      // Restore focus when the dialog closes.
      previousFocusRef.current?.focus();
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // When scope changes and has content, re-focus textarea.
  useEffect(() => {
    if (hasContent && textareaRef.current) {
      textareaRef.current.focus();
    }
  }, [scope, hasContent]);

  // ---------------------------------------------------------------------------
  // Keyboard handlers: Esc to close, Tab to trap.
  // ---------------------------------------------------------------------------
  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.key === "Escape") {
        onClose();
        return;
      }
      if (e.key === "Tab") {
        const dialog = dialogRef.current;
        if (!dialog) return;
        const focusable = getFocusable(dialog);
        if (focusable.length === 0) return;
        const first = focusable[0]!;
        const last = focusable[focusable.length - 1]!;
        if (e.shiftKey) {
          if (document.activeElement === first) {
            e.preventDefault();
            last.focus();
          }
        } else {
          if (document.activeElement === last) {
            e.preventDefault();
            first.focus();
          }
        }
      }
    },
    [onClose]
  );

  // ---------------------------------------------------------------------------
  // Click-outside to close.
  // ---------------------------------------------------------------------------
  function handleBackdropClick(e: React.MouseEvent<HTMLDivElement>): void {
    if (e.target === e.currentTarget) {
      onClose();
    }
  }

  // ---------------------------------------------------------------------------
  // Scope toggle handler.
  // ---------------------------------------------------------------------------
  function handleScopeChange(next: HandoffScope): void {
    if (next === scope) return;
    setScope(next);
    setCopyMessage("");
    setShowFallbackHint(false);
    // Emit scope telemetry. The count is computed against the new scope so it
    // reflects the comment count the user will see.
    const nextInScope = filterInScope(markers, next, effectivePrincipal);
    telemetry?.emit("web.handoff.scope", {
      ws,
      scope: next,
      commentCountBucket: bucketDocCount(nextInScope.length),
    });
  }

  // ---------------------------------------------------------------------------
  // Copy handler.
  // ---------------------------------------------------------------------------
  async function handleCopy(): Promise<void> {
    if (!hasContent) return;

    // Copy the CURRENT edited draft (user-owned), not the original generated
    // prompt — edits made in the textarea must be what lands on the clipboard.
    const textToCopy = draft;

    // Primary: navigator.clipboard.writeText.
    try {
      await navigator.clipboard.writeText(textToCopy);
      setCopyMessage("Copied to clipboard!");
      setShowFallbackHint(false);
      telemetry?.emit("web.handoff.copy", { ws, outcome: "success" });
      // Clear the confirmation after 3 seconds.
      setTimeout(() => {
        setCopyMessage("");
      }, 3000);
    } catch {
      // Clipboard API unavailable or denied.
      // Fallback: select the textarea text so the user can press ⌘/Ctrl-C.
      if (textareaRef.current) {
        textareaRef.current.select();
      }
      setShowFallbackHint(true);
      setCopyMessage("");
      telemetry?.emit("web.handoff.copy", { ws, outcome: "fallback" });
    }
  }

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------

  const mineLabel = "My comments";
  const allOpenLabel = "All open comments";

  // Button style helpers.
  const scopeBtnBase =
    "px-3 py-1.5 text-xs font-medium rounded-md focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 focus-visible:ring-offset-1";
  const scopeBtnActive = "dm-seg-active";
  const scopeBtnInactive = "bg-zinc-100 text-zinc-700 hover:bg-zinc-200";

  const copyBtnBase =
    "rounded-md px-4 py-2 text-sm font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 focus-visible:ring-offset-2";
  const copyBtnEnabled = "dm-btn-primary";
  // The transparent border keeps the disabled box the same size as the enabled
  // one (`.dm-btn-primary` carries its own) and as the bordered Close beside it.
  const copyBtnDisabled =
    "border border-transparent bg-zinc-200 text-zinc-400 cursor-not-allowed";

  return (
    /* Backdrop */
    <div
      role="presentation"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4"
      onClick={handleBackdropClick}
    >
      {/* Dialog */}
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="form-reply-title"
        className="relative flex w-full max-w-2xl flex-col rounded-xl border border-zinc-200 bg-white shadow-xl"
        style={{ maxHeight: "85vh" }}
        onKeyDown={handleKeyDown}
        // Prevent backdrop click from firing when clicking inside the dialog.
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between border-b border-zinc-200 px-5 py-4">
          {/* Epic #406 (an owner decision, settled by the boards): "Form reply"
              was a name only this codebase used. The verb is now "Copy agent
              handoff prompt" in the document's overflow menu, and the dialog it
              opens is titled for what it produces. */}
          <h2 id="form-reply-title" className="text-base font-semibold text-zinc-900">
            ✦ Agent handoff
          </h2>
          <button
            type="button"
            aria-label="Close Agent handoff dialog"
            onClick={onClose}
            className="rounded-md p-1 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>

        {/* Scope toggle */}
        <div className="flex shrink-0 items-center gap-2 border-b border-zinc-100 px-5 py-3">
          <span className="text-xs font-medium text-zinc-500">Scope:</span>
          <div role="group" aria-label="Comment scope" className="flex gap-1.5">
            <button
              type="button"
              aria-pressed={scope === "mine"}
              onClick={() => handleScopeChange("mine")}
              className={`${scopeBtnBase} ${scope === "mine" ? scopeBtnActive : scopeBtnInactive}`}
            >
              {mineLabel}
            </button>
            <button
              type="button"
              aria-pressed={scope === "all_open"}
              onClick={() => handleScopeChange("all_open")}
              className={`${scopeBtnBase} ${scope === "all_open" ? scopeBtnActive : scopeBtnInactive}`}
            >
              {allOpenLabel}
            </button>
          </div>
          {/* Comment count — always visible, updates with scope */}
          <span className="ml-auto text-xs text-zinc-500">
            {inScope.length === 0
              ? "No comments in scope"
              : inScope.length === 1
                ? "1 comment"
                : `${inScope.length} comments`}
          </span>
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {hasContent ? (
            <>
              <p className="mb-2 text-xs text-zinc-500">
                Review and edit the prompt below, then copy it to pass to an AI
                agent. Edits here don&apos;t affect your comments.
              </p>
              <textarea
                ref={textareaRef}
                aria-label="Generated agent handoff prompt"
                // Controlled on the local `draft` state: the value is seeded
                // from the generated prompt and re-seeded when the generated
                // text changes (scope switch / markers change, see the effect
                // above). Between re-seeds the textarea is user-owned — every
                // keystroke persists into `draft`, and Copy reads `draft`.
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                spellCheck={false}
                className="w-full resize-none rounded-md border border-zinc-200 bg-zinc-50 px-3 py-2 font-mono text-xs text-zinc-800 focus:border-zinc-400 focus:outline-none focus:ring-1 focus:ring-zinc-400"
                style={{ minHeight: "16rem" }}
              />
            </>
          ) : (
            <div
              role="status"
              aria-live="polite"
              className="flex flex-col items-center justify-center py-10 text-center"
            >
              <p className="mb-2 text-sm font-medium text-zinc-700">
                {scope === "mine" ? "No comments in scope" : "No open comments"}
              </p>
              <EmptyStateBody
                scope={scope}
                principalAvailable={effectivePrincipal != null}
              />
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex shrink-0 flex-col gap-2 border-t border-zinc-200 px-5 py-4">
          {/* Fallback hint (clipboard unavailable) — real text, not an error. */}
          {showFallbackHint ? (
            <p
              role="status"
              aria-live="polite"
              className="text-xs text-amber-700"
            >
              Clipboard unavailable — the text has been selected. Press{" "}
              <kbd className="rounded bg-zinc-100 px-1 py-0.5 font-mono text-[10px]">
                ⌘C
              </kbd>{" "}
              /{" "}
              <kbd className="rounded bg-zinc-100 px-1 py-0.5 font-mono text-[10px]">
                Ctrl-C
              </kbd>{" "}
              to copy.
            </p>
          ) : null}

          <div className="flex items-center justify-between gap-3">
            <button
              type="button"
              onClick={onClose}
              className="rounded-md border border-zinc-200 bg-white px-4 py-2 text-sm font-medium text-zinc-700 hover:bg-zinc-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 focus-visible:ring-offset-2"
            >
              Close
            </button>

            <div className="flex items-center gap-3">
              {/* aria-live copy confirmation — screen reader + visual */}
              <span
                role="status"
                aria-live="polite"
                aria-atomic="true"
                className="text-xs text-emerald-700"
              >
                {copyMessage}
              </span>

              <button
                type="button"
                onClick={() => void handleCopy()}
                disabled={!hasContent}
                aria-disabled={!hasContent}
                className={`${copyBtnBase} ${hasContent ? copyBtnEnabled : copyBtnDisabled}`}
              >
                Copy prompt
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
