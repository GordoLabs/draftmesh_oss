/**
 * Copy ID affordance for provenance fallback states (issue #765, spec §4.4).
 *
 * Shown only where a name is missing but an id was recorded (or an audit id
 * did not resolve) — never as decoration on a named row. The id itself is
 * always visible as muted, wrappable text, so a denied clipboard still leaves
 * the user something to select by hand; on failure we select it for them.
 */
import { useRef, useState } from "react";
import type { JSX } from "react";

export async function copyIdToClipboard(id: string): Promise<boolean> {
  try {
    const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
    if (!clipboard || typeof clipboard.writeText !== "function") return false;
    await clipboard.writeText(id);
    return true;
  } catch {
    return false;
  }
}

export function CopyIdButton(props: {
  id: string;
  label?: string;
  size?: "inline" | "touch";
  className?: string;
}): JSX.Element {
  const { id, label = "Copy ID", size = "inline", className } = props;
  const textRef = useRef<HTMLSpanElement | null>(null);
  const [status, setStatus] = useState<"idle" | "copied" | "failed">("idle");

  const onClick = (): void => {
    void copyIdToClipboard(id).then((ok) => {
      setStatus(ok ? "copied" : "failed");
      if (!ok && textRef.current) {
        try {
          window.getSelection()?.selectAllChildren(textRef.current);
        } catch {
          /* selection is best-effort */
        }
      }
    });
  };

  const buttonSize =
    size === "touch"
      ? "min-h-[44px] min-w-[44px] px-3"
      : "px-1 py-0.5";

  return (
    <span
      className={["inline-flex flex-wrap items-center gap-1", className].filter(Boolean).join(" ")}
      data-testid="copy-id"
    >
      <button
        type="button"
        aria-label={`Copy ID ${id}`}
        onClick={(e) => {
          e.stopPropagation();
          onClick();
        }}
        className={`${buttonSize} inline-flex items-center justify-center rounded text-xs font-medium text-zinc-600 underline decoration-dotted underline-offset-2 hover:text-zinc-900 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 dark:text-zinc-400 dark:hover:text-zinc-100`}
      >
        {label}
      </button>
      <span
        ref={textRef}
        data-testid="copy-id-text"
        className="break-all font-mono text-[11px] text-zinc-500 dark:text-zinc-400"
      >
        {id}
      </span>
      {status === "copied" ? (
        <span role="status" className="text-[11px] text-zinc-500 dark:text-zinc-400">
          Copied
        </span>
      ) : null}
      {status === "failed" ? (
        <span role="status" className="text-[11px] text-zinc-500 dark:text-zinc-400">
          Couldn't copy — the ID is selected.
        </span>
      ) : null}
    </span>
  );
}
