/**
 * A recorded identifier shown as secondary detail under a display name
 * (issue #769, spec §4.2).
 *
 * The short form (first 6 + "…" + last 4) keeps an audit row compact; the
 * section's "Show full IDs" toggle passes `display="full"`. The full id is
 * always what Copy puts on the clipboard, and `title` carries it as a
 * supplement only. A failed copy switches this instance to full mode so the
 * id can be selected by hand. Clipboard access is shared with CopyIdButton
 * (`copyIdToClipboard`) — never duplicated here.
 */
import { useEffect, useRef, useState } from "react";
import type { JSX } from "react";
import { copyIdToClipboard } from "./copy-id-button";

/** First 6 + "…" + last 4; an id of 12 characters or fewer is shown whole. */
export function shortRecordedId(id: string): string {
  if (id.length <= 12) return id;
  return `${id.slice(0, 6)}…${id.slice(-4)}`;
}

const ANNOUNCE_MS = 2000;

export function RecordedId(props: {
  id: string;
  /** what the id belongs to, for the accessible name: "Sasha Harper" */
  subject: string;
  /** "full" when the section's Show full IDs toggle is on */
  display?: "short" | "full";
  size?: "desktop" | "phone";
}): JSX.Element {
  const { id, subject, display = "short", size = "desktop" } = props;
  const [status, setStatus] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (timer.current !== null) clearTimeout(timer.current);
    };
  }, []);

  const full = display === "full" || status === "failed";

  const onCopy = (): void => {
    void copyIdToClipboard(id).then((ok) => {
      if (!mounted.current) return;
      if (timer.current !== null) {
        clearTimeout(timer.current);
        timer.current = null;
      }
      if (ok) {
        setStatus("copied");
        timer.current = setTimeout(() => {
          timer.current = null;
          if (mounted.current) setStatus((s) => (s === "copied" ? "idle" : s));
        }, ANNOUNCE_MS);
      } else {
        // Stays in full mode: the id must remain selectable by hand.
        setStatus("failed");
      }
    });
  };

  const buttonSize =
    size === "phone" ? "min-h-[44px] min-w-[44px] px-3" : "min-h-[24px] min-w-[24px] px-1";

  return (
    <span className="inline-flex max-w-full flex-wrap items-center gap-1" data-testid="recorded-id">
      <code
        title={id}
        data-testid="recorded-id-text"
        className={[
          "font-mono text-[11px] text-[#5a6874] dark:text-zinc-400",
          full ? "break-all" : "whitespace-nowrap",
        ].join(" ")}
      >
        {full ? id : shortRecordedId(id)}
      </code>
      <button
        type="button"
        aria-label={`Copy ID for ${subject}`}
        onClick={(e) => {
          e.stopPropagation();
          onCopy();
        }}
        className={`${buttonSize} inline-flex items-center justify-center rounded text-[11px] font-medium text-[#5a6874] underline decoration-dotted underline-offset-2 hover:text-zinc-900 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[#1f6feb] dark:text-zinc-400 dark:hover:text-zinc-100`}
      >
        Copy
      </button>
      <span role="status" aria-live="polite" className="text-[11px] text-[#5a6874] dark:text-zinc-400">
        {status === "copied" ? "Copied" : status === "failed" ? "Couldn't copy — select the ID instead" : ""}
      </span>
    </span>
  );
}
