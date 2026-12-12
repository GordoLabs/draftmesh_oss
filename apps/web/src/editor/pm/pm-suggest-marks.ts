// Attribute-less marks for a not-yet-submitted "type-over Suggesting" edit
// (Phase 2b). Unlike pm-suggestion-decor.ts's DecorationSet (which paints
// already-committed `type:"suggestion"` markers over plain text, read from
// the markdown source), these marks live IN the PM doc itself: typed text
// gets `suggestIns`, the struck original text it's replacing gets
// `suggestDel`. They carry no attrs and are never serialized to markdown —
// the suggest-capture plugins that create them are responsible for turning
// the marked ranges into a real `@draftmesh` suggestion marker (and
// stripping the marks) before anything reaches pm-serialize.ts.
//
// parseHTML is deliberately constrained to the `.dm-suggest-pending` class so
// that pasting ordinary `<ins>`/`<del>` HTML in edit mode does NOT resurrect
// these marks — only this file's own renderHTML output round-trips back in.
import { Mark } from "@tiptap/core";

export const SuggestIns = Mark.create({
  name: "suggestIns",
  inclusive: true,
  excludes: "suggestDel",

  parseHTML() {
    return [{ tag: "ins.dm-suggest-pending" }];
  },

  renderHTML() {
    return ["ins", { class: "dm-suggest-ins dm-suggest-pending" }, 0];
  },
});

export const SuggestDel = Mark.create({
  name: "suggestDel",
  inclusive: false,
  excludes: "suggestIns",

  parseHTML() {
    return [{ tag: "del.dm-suggest-pending" }];
  },

  renderHTML() {
    return ["del", { class: "dm-suggest-del dm-suggest-pending" }, 0];
  },
});
