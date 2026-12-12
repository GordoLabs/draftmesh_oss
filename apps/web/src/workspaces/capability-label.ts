// User-facing text for a share capability (issue #56).
//
// One definition for both surfaces: the picker's "Shared with you" chip and the
// mobile Me screen's row subtitle. Two copies of a claim about what the user is
// allowed to do is exactly the pair that drifts, and the mobile chunk cannot
// import `ui/*` (see the chunk-boundary rule in mobile-app.tsx), so the shared
// home is here rather than in the section component.
//
// An exhaustive Record rather than a switch or a lookup with a fallback: a
// fifth capability then fails to compile here instead of rendering a blank chip
// next to a document.

import type { Capability } from "@draftmesh/contracts";

export const CAPABILITY_LABEL: Record<Capability, string> = {
  view: "Can view",
  comment: "Can comment",
  suggest: "Can suggest",
  edit: "Can edit",
};
