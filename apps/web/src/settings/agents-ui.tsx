// Pieces the Agents settings share (agents-section.tsx, connect-app.tsx).

import { useState, type JSX } from "react";

export const BUTTON =
  "rounded border border-zinc-200 bg-white px-2.5 py-1 text-[12px] font-medium text-zinc-700 hover:bg-zinc-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:opacity-40";
export const PRIMARY =
  "rounded bg-zinc-900 px-2.5 py-1 text-[12px] font-medium text-white hover:bg-zinc-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 disabled:opacity-40";
export const FIELD =
  "rounded border border-zinc-300 bg-white px-2 py-1 text-[12px] focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500";
export const LABEL = "block text-[11px] font-medium text-zinc-600";
export const ERROR = "text-[12px] text-red-700";

export function dateText(ms: number | null): string {
  if (ms === null) return "Never";
  return new Date(ms).toLocaleDateString();
}

export function CopyButton({ text, label }: { text: string; label: string }): JSX.Element {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      setState("copied");
    } catch {
      setState("failed");
    }
  }
  return (
    <span className="inline-flex items-center gap-2">
      <button type="button" className={BUTTON} aria-label={label} onClick={() => void copy()}>
        Copy
      </button>
      {state === "copied" ? <span className="text-[11px] text-zinc-600">Copied</span> : null}
      {state === "failed" ? <span className="text-[11px] text-red-700">Copy failed. Select it and copy it yourself.</span> : null}
    </span>
  );
}
