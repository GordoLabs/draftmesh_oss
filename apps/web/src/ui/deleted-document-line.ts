// The deleted-document page's one sentence (issue #1648, spec §7), shared by
// the desktop page and the phone reader. Its own module so the phone bundle
// takes the words without the desktop page's History rail.

import type { DeletedBlock, PurgedBlock } from "../workspaces/doc-delete";
import { formatShortDate } from "./relative-time";

/** "Dana Whitfield deleted it on Nov 21. Its history is kept." */
export function deletedPageLine(block: DeletedBlock, now: number): string {
  const on = formatShortDate(block.at, now);
  const who = block.byName === "" ? "Someone" : block.byName;
  return `${who} deleted it${on === "" ? "" : ` on ${on}`}. Its history is kept.`;
}

/** Issue #1708 (spec section 4.8): "Dana Whitfield purged it on Nov 25. Nothing of it can be restored." */
export function purgedPageLine(block: PurgedBlock, now: number): string {
  const on = formatShortDate(block.at, now);
  const who = block.byName.trim() === "" ? "Someone" : block.byName;
  return `${who} purged it${on === "" ? "" : ` on ${on}`}. Nothing of it can be restored.`;
}
