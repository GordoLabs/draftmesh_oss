// Moved to @draftmesh/contracts (packages/contracts/src/markers/section-anchor.ts)
// so the server-side guest projection tier and the web client resolve a section
// scope with ONE implementation. This module is a thin re-export kept so the
// existing web import sites (document-view.tsx, the parity spec) keep working;
// new callers should import from "@draftmesh/contracts" directly.
export {
  resolveSectionAnchor,
  slugForHeadingAtOffset,
  type SectionAnchor,
  type SectionResolution,
} from "@draftmesh/contracts";
