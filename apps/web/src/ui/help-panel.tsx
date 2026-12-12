// HelpPanel — the in-app user guide (account menu → "Help & user guide").
//
// A modal with a topic nav on the left and rendered markdown on the right.
// Content is authored in src/help/content/*.md and rendered with the same
// ProseMarkdown pipeline documents use. The guide is text only.
//
// Modal conventions: role="dialog" + aria-modal + aria-labelledby, Esc and
// backdrop close, initial focus on Close.

import { useEffect, useRef, useState, type JSX } from "react";
import { createPortal } from "react-dom";
import { HELP_TOPICS } from "../help";
import { ProseMarkdown } from "./markdown-view";

export interface HelpPanelProps {
  /** Version and verified build stamp from the connected daemon, if known. */
  buildLabel?: string;
  /**
   * Open on this topic instead of the first one. Used by callers that already
   * know what the reader is asking about: a HelpLink inside a dialog opens the
   * guide at its own topic (HELP_OPEN_EVENT, handled by the settings menu).
   *
   * An id that matches nothing falls back to the first topic, so a stale
   * caller lands on the guide rather than on a blank pane.
   */
  initialTopicId?: string;
  onClose: () => void;
}

export function HelpPanel(props: HelpPanelProps): JSX.Element {
  // Read ONCE, as initial state: this is where the panel OPENS, not a
  // controlled value. Syncing it on every change would fight the nav.
  const [topicId, setTopicId] = useState(
    () =>
      HELP_TOPICS.find((t) => t.id === props.initialTopicId)?.id ?? HELP_TOPICS[0]!.id
  );
  const closeRef = useRef<HTMLButtonElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);

  const topic = HELP_TOPICS.find((t) => t.id === topicId) ?? HELP_TOPICS[0]!;

  useEffect(() => {
    closeRef.current?.focus();
  }, []);

  // Reading position belongs to the topic, not the panel.
  useEffect(() => {
    if (contentRef.current) contentRef.current.scrollTop = 0;
  }, [topicId]);

  function handleKeyDown(e: React.KeyboardEvent): void {
    if (e.key === "Escape") {
      // Load-bearing, and MORE so now that the overlay is portalled: a React
      // portal still propagates synthetic events up the REACT tree, so without
      // this an Escape typed in the guide would also reach the dialog the
      // guide is floating over and close both.
      e.stopPropagation();
      props.onClose();
    }
  }

  const overlay = (
    <div
      role="presentation"
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/30 p-4"
      onClick={props.onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="dm-help-title"
        className="relative flex h-[88vh] w-full max-w-5xl flex-col rounded-xl border border-zinc-200 bg-white shadow-xl"
        onKeyDown={handleKeyDown}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between border-b border-zinc-200 px-5 py-4">
          <div>
            <h2 id="dm-help-title" className="text-base font-semibold text-zinc-900">
              Help & user guide
            </h2>
            <p className="mt-1 text-sm text-zinc-600">
              How to work with documents, review, roles and agents in DraftMesh.
            </p>
          </div>
          <button
            ref={closeRef}
            type="button"
            onClick={props.onClose}
            aria-label="Close"
            className="rounded p-1 text-zinc-500 hover:bg-zinc-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
          >
            ✕
          </button>
        </div>

        <div className="flex min-h-0 flex-1 max-sm:flex-col">
          <nav
            aria-label="Help topics"
            className="flex w-56 shrink-0 flex-col overflow-y-auto border-r border-zinc-200 p-3 max-sm:max-h-[30vh] max-sm:w-full max-sm:border-r-0 max-sm:border-b"
          >
            <ul className="flex flex-col gap-0.5">
              {HELP_TOPICS.map((t) => (
                <li key={t.id}>
                  <button
                    type="button"
                    aria-current={t.id === topic.id ? "page" : undefined}
                    onClick={() => setTopicId(t.id)}
                    className={`w-full rounded px-2.5 py-1.5 text-left text-[13px] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 ${
                      t.id === topic.id
                        ? "bg-zinc-100 font-medium text-zinc-900"
                        : "text-zinc-600 hover:bg-zinc-50 hover:text-zinc-900"
                    }`}
                  >
                    {t.title}
                  </button>
                </li>
              ))}
            </ul>
            <p className="mt-auto pt-3 text-[12px] text-zinc-500">
              Guide doesn&apos;t cover it?{" "}
              <a
                href="mailto:support@draftmesh.com"
                className="text-zinc-700 underline underline-offset-2 hover:text-zinc-900"
              >
                Email support@draftmesh.com
              </a>
              {props.buildLabel ? <span className="mt-2 block" data-testid="help-build">DraftMesh {props.buildLabel}</span> : null}
            </p>
          </nav>

          <div ref={contentRef} className="dm-help-content min-h-0 flex-1 overflow-y-auto px-8 py-6 max-sm:px-4">
            <ProseMarkdown content={topic.content} />
          </div>
        </div>
      </div>
    </div>
  );

  // Portalled to <body> at z-[70], above the z-50 band every in-tree modal
  // shares: the guide is rendered from the settings menu inside the header,
  // and a HelpLink inside a dialog (New document, say) must open the guide ON
  // TOP of that dialog, not underneath it where its backdrop would swallow the
  // next click (epic #406 Phase 3).
  return typeof document === "undefined" ? overlay : createPortal(overlay, document.body);
}
