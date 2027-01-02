// The coloured initial that stands for a workspace. The colour comes from the
// workspace's id, so it is the same on every screen and survives a rename. It is
// decoration beside the name, never the only thing that tells two apart.

import type { JSX } from "react";

/** Each holds white text at 4.5:1 or better. */
const COLORS = ["#315cf5", "#1f7a5c", "#8a4b9e", "#9a5b13", "#b03a5b", "#2f6f8f", "#5a6b1f", "#6a55c2"];

export function workspaceColor(ws: string): string {
  let hash = 0;
  for (let i = 0; i < ws.length; i += 1) hash = (hash * 31 + ws.charCodeAt(i)) >>> 0;
  return COLORS[hash % COLORS.length]!;
}

export function WorkspaceTile(props: { ws: string; name: string; className?: string }): JSX.Element {
  const initial = [...props.name.trim()][0]?.toUpperCase() ?? "";
  return (
    <span
      aria-hidden="true"
      data-dm-workspace-tile={initial}
      style={{ backgroundColor: workspaceColor(props.ws) }}
      className={`flex shrink-0 select-none items-center justify-center rounded-[7px] text-[13px] font-bold text-white before:content-[attr(data-dm-workspace-tile)] ${props.className ?? "h-7 w-7"}`}
    />
  );
}
