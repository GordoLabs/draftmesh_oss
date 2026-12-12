# Over-escape regression corpus (bug-2026-07-10)

Ordinary technical prose full of snake_case identifiers and literal square
brackets — the exact shapes that used to over-escape and lock these blocks
into non-editable islands.

- The daemon's server_error handler retries once before giving up.
- Config lives under .draftmesh/focus_group/_index.md on disk.
- Every reply thread exposes a replies[] array on the payload.
- Each section in the doc has a per-section "[edit]" link next to its title.
- Open items are still tagged [TODO] until triage picks them up.

Mixed identifiers and brackets in one sentence: focus_group config lives at
_index.md, and the replies[] array is empty until someone opens the "[edit]"
link for that [TODO] item.
