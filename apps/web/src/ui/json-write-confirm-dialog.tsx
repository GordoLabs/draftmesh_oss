// JsonWriteConfirmDialog — the host-side authorization for a doc-frame
// `writeJson` ask (issue #132).
//
// The framed document can only ASK to write (UNTRUSTED INPUT note in
// html-doc-frame.tsx); this dialog is the explicit user act that turns the ask
// into an authenticated save. It therefore renders entirely in the HOST layer
// — outside the frame, unspoofable by frame content — and everything it shows
// from the request (path, payload) is rendered as React text nodes, never
// HTML. Every write prompts: there is no "remember my choice".
//
// PORTALLED TO `document.body` — the render site sits inside the prose
// container, whose sibling doc bar is `sticky z-30`: a `z-50` rendered in
// place loses to it (backdrop not covering the bar's controls, the dialog's
// own title strip occluded). Same fix, for the same reason, as
// comment-popout.tsx and connect-agent-dialog.tsx.
//
// The frame chooses WHEN this dialog appears (there is no preceding host-side
// gesture), which invites click-redressing: bait the user into a double-click
// whose second click lands on Save the instant the dialog mounts. So the Save
// button is inert for its first {@link ARMING_MS} — the browser-permission-
// prompt convention. Initial focus on "Don't save" closes the keyboard
// variant of the same attack.
//
// Otherwise the established modal pattern (workspace-unregister-dialog /
// duplicate-workspace-dialog): focus-trapped, Esc and click-outside both
// DECLINE (identical to "Don't save" — the document's promise rejects with
// "denied", nothing is written), role="dialog" with aria-labelledby. Esc is
// listened for on `document`, not the dialog div: the sandboxed frame can pull
// focus back into itself at any time, and Esc must keep declining even then.

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import { createPortal } from "react-dom";

const FOCUSABLE_SELECTORS =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

function getFocusable(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTORS));
}

/** How long Save stays inert after mount (anti-click-redress arming delay). */
export const ARMING_MS = 500;

/** Longest preview slice rendered into the <pre>. The payload can legally be
 * ~1 MiB; laying out hundreds of thousands of line boxes just to open a modal
 * would freeze the tab, and the byte counts already carry the size signal. */
const MAX_PREVIEW_CHARS = 20_000;

/** "1.2 KB"-style size label; exact bytes below 1 KB. */
function formatBytes(n: number): string {
  if (n < 1024) return `${String(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * The signed size change, from RAW byte counts rather than from the rounded
 * labels either side of the arrow — the truthful number is the one that
 * decides whether this write is a tweak or a rewrite. A true minus sign, not
 * a hyphen, so "−0.2 KB" cannot read as a list bullet.
 */
export function formatByteDelta(currentBytes: number, newBytes: number): string {
  const delta = newBytes - currentBytes;
  if (delta === 0) return "no change in size";
  const magnitude = Math.abs(delta);
  // Scaled to the unit of the LARGER side, so "1.2 KB → 1.4 KB (+0.2 KB)"
  // reads as one arithmetic sentence rather than mixing KB with bytes. A
  // change too small to show at that scale falls back to its own unit, so a
  // one-byte edit never prints "+0.0 KB".
  const scale = Math.max(currentBytes, newBytes);
  const unit = scale < 1024 ? 1 : scale < 1024 * 1024 ? 1024 : 1024 * 1024;
  const suffix = unit === 1 ? "B" : unit === 1024 ? "KB" : "MB";
  const scaled = unit === 1 ? String(magnitude) : (magnitude / unit).toFixed(1);
  const sign = delta > 0 ? "+" : "−";
  if (scaled === "0.0") return `${sign}${formatBytes(magnitude)}`;
  return `${sign}${scaled} ${suffix}`;
}

export interface JsonWriteConfirmDialogProps {
  /** Workspace-relative target path (already gated: safe relative, .json,
   * free of control/bidi-format characters). */
  path: string;
  /** The exact serialized bytes that will be written on confirm. */
  newContent: string;
  /** What the target holds now, for the size-delta framing. */
  currentContent: string;
  /** The explicit "save" choice — the ONLY path that leads to a write. */
  onConfirm: () => void;
  /** Every other way out: Don't save, Esc, click-outside. */
  onDecline: () => void;
}

export function JsonWriteConfirmDialog(props: JsonWriteConfirmDialogProps): JSX.Element {
  const { path, newContent, currentContent, onConfirm, onDecline } = props;

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const declineRef = useRef<HTMLButtonElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const [armed, setArmed] = useState(false);
  /** The payload preview is collapsed by default — the path and the size
   * delta are what the decision turns on. */
  const [previewOpen, setPreviewOpen] = useState(false);

  // Focus management: trap focus inside the dialog; first focus on the
  // decline button; restore prior focus when the dialog closes.
  useEffect(() => {
    previousFocusRef.current = document.activeElement as HTMLElement | null;
    requestAnimationFrame(() => {
      declineRef.current?.focus();
    });
    return () => {
      previousFocusRef.current?.focus();
    };
  }, []);

  // Save arms only after the delay — see the click-redress note up top.
  useEffect(() => {
    const timer = setTimeout(() => setArmed(true), ARMING_MS);
    return () => clearTimeout(timer);
  }, []);

  // Esc on `document`: still declines when the frame has stolen focus.
  useEffect(() => {
    function onDocKeyDown(e: globalThis.KeyboardEvent): void {
      if (e.key === "Escape") onDecline();
    }
    document.addEventListener("keydown", onDocKeyDown);
    return () => document.removeEventListener("keydown", onDocKeyDown);
  }, [onDecline]);

  const handleKeyDown = useCallback((e: KeyboardEvent<HTMLDivElement>) => {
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
  }, []);

  function handleBackdropClick(e: MouseEvent<HTMLDivElement>): void {
    if (e.target === e.currentTarget) {
      onDecline();
    }
  }

  const newBytes = new TextEncoder().encode(newContent).length;
  const currentBytes = new TextEncoder().encode(currentContent).length;
  const preview =
    newContent.length > MAX_PREVIEW_CHARS ? newContent.slice(0, MAX_PREVIEW_CHARS) : newContent;

  return createPortal(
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
        aria-labelledby="json-write-confirm-title"
        className="relative flex max-h-[85vh] w-full max-w-lg flex-col rounded-xl border border-zinc-200 bg-white shadow-xl"
        onKeyDown={handleKeyDown}
        // Prevent backdrop click from firing when clicking inside the dialog.
        onClick={(e) => e.stopPropagation()}
      >
        <div className="min-h-0 overflow-y-auto px-5 py-4">
          <h2 id="json-write-confirm-title" className="text-base font-semibold text-zinc-900">
            Save data to this workspace?
          </h2>
          {/* ONE line, led by the path and the size delta — the two facts a
              yes/no turns on. dir + isolation: belt on top of the bridge's
              refusal of bidi/control characters — the confirmed path must
              always read exactly as it will be written. */}
          <p className="mt-3 text-sm text-zinc-800">
            <span
              dir="ltr"
              style={{ unicodeBidi: "isolate" }}
              className="font-medium text-zinc-900"
            >
              {path}
            </span>
            {" · "}
            {formatBytes(currentBytes)} → {formatBytes(newBytes)} ({formatByteDelta(currentBytes, newBytes)})
          </p>
          <p className="mt-1 text-xs text-zinc-500">
            Saving creates a new version under your name; earlier versions stay in the
            document&apos;s history.
          </p>
          {/* A <button>, never <details>/<summary>: a summary element is
              natively focusable but matches none of FOCUSABLE_SELECTORS, so
              Tab would walk straight out of this dialog's trap. The panel
              stays mounted and `hidden` — out of layout and out of the
              accessibility tree, with no re-layout of a 20k-character <pre>
              on each toggle. */}
          <div className="mt-3">
            <button
              type="button"
              aria-expanded={previewOpen}
              aria-controls="json-write-preview"
              onClick={() => setPreviewOpen((open) => !open)}
              className="text-sm font-medium text-zinc-700 underline underline-offset-2 hover:text-zinc-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
            >
              {/* The label names the ACTION the press performs, so it has to
                  flip with the panel: "Show …" over an already-open <pre> is a
                  control whose visible name contradicts its `aria-expanded`. */}
              {previewOpen ? "Hide what will be written" : "Show what will be written"}
            </button>
            <div id="json-write-preview" hidden={!previewOpen}>
              <pre className="mt-2 max-h-60 overflow-auto rounded-lg border border-zinc-200 bg-zinc-50 p-3 text-xs text-zinc-700">
                {preview}
              </pre>
              {newContent.length > MAX_PREVIEW_CHARS ? (
                <p className="mt-1 text-xs text-zinc-500">
                  Preview truncated — the full {formatBytes(newBytes)} will be saved.
                </p>
              ) : null}
            </div>
          </div>
        </div>
        <div className="flex justify-end gap-2 border-t border-zinc-200 px-5 py-3">
          <button
            ref={declineRef}
            type="button"
            onClick={onDecline}
            className="rounded border border-zinc-300 px-3 py-1.5 text-sm text-zinc-700 hover:bg-zinc-50"
          >
            Don&apos;t save
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={!armed}
            className="rounded bg-zinc-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-zinc-700 disabled:cursor-default disabled:opacity-50"
          >
            Save
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
