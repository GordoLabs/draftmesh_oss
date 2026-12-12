# Storage Engine Reference

This reference collects internal notes on the storage engine's moving parts, written up section by section as the implementation solidified.

## Sync Engine Internals (part 1)

The capture pipeline hashes file bytes before deciding whether a snapshot is needed, which closes the same-second data-loss window that a stat-cache comparison would miss. The daemon refuses to start against a corrupt state directory instead of guessing at recovery, and that refusal is a deliberate design choice, not an oversight.

Every workspace mutex serializes writes at the per-workspace granularity, so two agents editing different files never contend with each other. Replica ingestion goes through a single public `notify(path)` seam so the in-suite tests never depend on real filesystem watcher timing.

- First consideration: The capture pipeline hashes file bytes before deciding whether a snapshot is needed, which closes the same-second data-loss window that a stat-cache comparison would miss.
- Second consideration: Every workspace mutex serializes writes at the per-workspace granularity, so two agents editing different files never contend with each other.
  - A nested clarification worth keeping close to the point above.

| Metric | Value |
| :----- | ----: |
| captures | 1000 |
| conflicts | 0 |

```ts
function sectionCheck(id: number): boolean {
  return id % 2 === 0;
}
```

## Merge Conflict Handling (part 1)

Every workspace mutex serializes writes at the per-workspace granularity, so two agents editing different files never contend with each other. Replica ingestion goes through a single public `notify(path)` seam so the in-suite tests never depend on real filesystem watcher timing.

A conflicting merge always produces a marker rather than silently picking a winner, because losing an edit quietly is worse than surfacing a decision. The `@draftmesh` marker envelope stays byte-preserved as an opaque island until a later phase teaches the editor to understand its contents structurally.

- First consideration: Every workspace mutex serializes writes at the per-workspace granularity, so two agents editing different files never contend with each other.
- Second consideration: A conflicting merge always produces a marker rather than silently picking a winner, because losing an edit quietly is worse than surfacing a decision.
  - A nested clarification worth keeping close to the point above.

## Watcher Event Pipeline (part 1)

A conflicting merge always produces a marker rather than silently picking a winner, because losing an edit quietly is worse than surfacing a decision. The `@draftmesh` marker envelope stays byte-preserved as an opaque island until a later phase teaches the editor to understand its contents structurally.

The daemon refuses to start against a corrupt state directory instead of guessing at recovery, and that refusal is a deliberate design choice, not an oversight. Frontmatter is treated as a single synthetic block so the delimiters and body travel together through the same parse pass.

- First consideration: A conflicting merge always produces a marker rather than silently picking a winner, because losing an edit quietly is worse than surfacing a decision.
- Second consideration: The daemon refuses to start against a corrupt state directory instead of guessing at recovery, and that refusal is a deliberate design choice, not an oversight.
  - A nested clarification worth keeping close to the point above.

## Capture Snapshot Lifecycle (part 1)

The daemon refuses to start against a corrupt state directory instead of guessing at recovery, and that refusal is a deliberate design choice, not an oversight. Frontmatter is treated as a single synthetic block so the delimiters and body travel together through the same parse pass.

Replica ingestion goes through a single public `notify(path)` seam so the in-suite tests never depend on real filesystem watcher timing. Portability is the whole point: any tool that can open a plain markdown file can edit these documents without DraftMesh installed at all.

- First consideration: The daemon refuses to start against a corrupt state directory instead of guessing at recovery, and that refusal is a deliberate design choice, not an oversight.
- Second consideration: Replica ingestion goes through a single public `notify(path)` seam so the in-suite tests never depend on real filesystem watcher timing.
  - A nested clarification worth keeping close to the point above.

## Workspace Bootstrapping (part 1)

Replica ingestion goes through a single public `notify(path)` seam so the in-suite tests never depend on real filesystem watcher timing. Portability is the whole point: any tool that can open a plain markdown file can edit these documents without DraftMesh installed at all.

The `@draftmesh` marker envelope stays byte-preserved as an opaque island until a later phase teaches the editor to understand its contents structurally. The capture pipeline hashes file bytes before deciding whether a snapshot is needed, which closes the same-second data-loss window that a stat-cache comparison would miss.

- First consideration: Replica ingestion goes through a single public `notify(path)` seam so the in-suite tests never depend on real filesystem watcher timing.
- Second consideration: The `@draftmesh` marker envelope stays byte-preserved as an opaque island until a later phase teaches the editor to understand its contents structurally.
  - A nested clarification worth keeping close to the point above.

| Metric | Value |
| :----- | ----: |
| captures | 1004 |
| conflicts | 4 |

## Marker Envelope Format (part 1)

The `@draftmesh` marker envelope stays byte-preserved as an opaque island until a later phase teaches the editor to understand its contents structurally. The capture pipeline hashes file bytes before deciding whether a snapshot is needed, which closes the same-second data-loss window that a stat-cache comparison would miss.

Frontmatter is treated as a single synthetic block so the delimiters and body travel together through the same parse pass. Every workspace mutex serializes writes at the per-workspace granularity, so two agents editing different files never contend with each other.

- First consideration: The `@draftmesh` marker envelope stays byte-preserved as an opaque island until a later phase teaches the editor to understand its contents structurally.
- Second consideration: Frontmatter is treated as a single synthetic block so the delimiters and body travel together through the same parse pass.
  - A nested clarification worth keeping close to the point above.

```ts
function sectionCheck(id: number): boolean {
  return id % 2 === 0;
}
```

## Replica Notification Flow (part 1)

Frontmatter is treated as a single synthetic block so the delimiters and body travel together through the same parse pass. Every workspace mutex serializes writes at the per-workspace granularity, so two agents editing different files never contend with each other.

Portability is the whole point: any tool that can open a plain markdown file can edit these documents without DraftMesh installed at all. A conflicting merge always produces a marker rather than silently picking a winner, because losing an edit quietly is worse than surfacing a decision.

- First consideration: Frontmatter is treated as a single synthetic block so the delimiters and body travel together through the same parse pass.
- Second consideration: Portability is the whole point: any tool that can open a plain markdown file can edit these documents without DraftMesh installed at all.
  - A nested clarification worth keeping close to the point above.

## State Directory Layout (part 1)

Portability is the whole point: any tool that can open a plain markdown file can edit these documents without DraftMesh installed at all. A conflicting merge always produces a marker rather than silently picking a winner, because losing an edit quietly is worse than surfacing a decision.

The capture pipeline hashes file bytes before deciding whether a snapshot is needed, which closes the same-second data-loss window that a stat-cache comparison would miss. The daemon refuses to start against a corrupt state directory instead of guessing at recovery, and that refusal is a deliberate design choice, not an oversight.

- First consideration: Portability is the whole point: any tool that can open a plain markdown file can edit these documents without DraftMesh installed at all.
- Second consideration: The capture pipeline hashes file bytes before deciding whether a snapshot is needed, which closes the same-second data-loss window that a stat-cache comparison would miss.
  - A nested clarification worth keeping close to the point above.

## Sync Engine Internals (part 2)

The capture pipeline hashes file bytes before deciding whether a snapshot is needed, which closes the same-second data-loss window that a stat-cache comparison would miss. The daemon refuses to start against a corrupt state directory instead of guessing at recovery, and that refusal is a deliberate design choice, not an oversight.

Every workspace mutex serializes writes at the per-workspace granularity, so two agents editing different files never contend with each other. Replica ingestion goes through a single public `notify(path)` seam so the in-suite tests never depend on real filesystem watcher timing.

- First consideration: The capture pipeline hashes file bytes before deciding whether a snapshot is needed, which closes the same-second data-loss window that a stat-cache comparison would miss.
- Second consideration: Every workspace mutex serializes writes at the per-workspace granularity, so two agents editing different files never contend with each other.
  - A nested clarification worth keeping close to the point above.

| Metric | Value |
| :----- | ----: |
| captures | 1008 |
| conflicts | 1 |

## Merge Conflict Handling (part 2)

Every workspace mutex serializes writes at the per-workspace granularity, so two agents editing different files never contend with each other. Replica ingestion goes through a single public `notify(path)` seam so the in-suite tests never depend on real filesystem watcher timing.

A conflicting merge always produces a marker rather than silently picking a winner, because losing an edit quietly is worse than surfacing a decision. The `@draftmesh` marker envelope stays byte-preserved as an opaque island until a later phase teaches the editor to understand its contents structurally.

- First consideration: Every workspace mutex serializes writes at the per-workspace granularity, so two agents editing different files never contend with each other.
- Second consideration: A conflicting merge always produces a marker rather than silently picking a winner, because losing an edit quietly is worse than surfacing a decision.
  - A nested clarification worth keeping close to the point above.

## Watcher Event Pipeline (part 2)

A conflicting merge always produces a marker rather than silently picking a winner, because losing an edit quietly is worse than surfacing a decision. The `@draftmesh` marker envelope stays byte-preserved as an opaque island until a later phase teaches the editor to understand its contents structurally.

The daemon refuses to start against a corrupt state directory instead of guessing at recovery, and that refusal is a deliberate design choice, not an oversight. Frontmatter is treated as a single synthetic block so the delimiters and body travel together through the same parse pass.

- First consideration: A conflicting merge always produces a marker rather than silently picking a winner, because losing an edit quietly is worse than surfacing a decision.
- Second consideration: The daemon refuses to start against a corrupt state directory instead of guessing at recovery, and that refusal is a deliberate design choice, not an oversight.
  - A nested clarification worth keeping close to the point above.

```ts
function sectionCheck(id: number): boolean {
  return id % 2 === 0;
}
```

## Capture Snapshot Lifecycle (part 2)

The daemon refuses to start against a corrupt state directory instead of guessing at recovery, and that refusal is a deliberate design choice, not an oversight. Frontmatter is treated as a single synthetic block so the delimiters and body travel together through the same parse pass.

Replica ingestion goes through a single public `notify(path)` seam so the in-suite tests never depend on real filesystem watcher timing. Portability is the whole point: any tool that can open a plain markdown file can edit these documents without DraftMesh installed at all.

- First consideration: The daemon refuses to start against a corrupt state directory instead of guessing at recovery, and that refusal is a deliberate design choice, not an oversight.
- Second consideration: Replica ingestion goes through a single public `notify(path)` seam so the in-suite tests never depend on real filesystem watcher timing.
  - A nested clarification worth keeping close to the point above.

## Workspace Bootstrapping (part 2)

Replica ingestion goes through a single public `notify(path)` seam so the in-suite tests never depend on real filesystem watcher timing. Portability is the whole point: any tool that can open a plain markdown file can edit these documents without DraftMesh installed at all.

The `@draftmesh` marker envelope stays byte-preserved as an opaque island until a later phase teaches the editor to understand its contents structurally. The capture pipeline hashes file bytes before deciding whether a snapshot is needed, which closes the same-second data-loss window that a stat-cache comparison would miss.

- First consideration: Replica ingestion goes through a single public `notify(path)` seam so the in-suite tests never depend on real filesystem watcher timing.
- Second consideration: The `@draftmesh` marker envelope stays byte-preserved as an opaque island until a later phase teaches the editor to understand its contents structurally.
  - A nested clarification worth keeping close to the point above.

| Metric | Value |
| :----- | ----: |
| captures | 1012 |
| conflicts | 5 |

## Marker Envelope Format (part 2)

The `@draftmesh` marker envelope stays byte-preserved as an opaque island until a later phase teaches the editor to understand its contents structurally. The capture pipeline hashes file bytes before deciding whether a snapshot is needed, which closes the same-second data-loss window that a stat-cache comparison would miss.

Frontmatter is treated as a single synthetic block so the delimiters and body travel together through the same parse pass. Every workspace mutex serializes writes at the per-workspace granularity, so two agents editing different files never contend with each other.

- First consideration: The `@draftmesh` marker envelope stays byte-preserved as an opaque island until a later phase teaches the editor to understand its contents structurally.
- Second consideration: Frontmatter is treated as a single synthetic block so the delimiters and body travel together through the same parse pass.
  - A nested clarification worth keeping close to the point above.

## Replica Notification Flow (part 2)

Frontmatter is treated as a single synthetic block so the delimiters and body travel together through the same parse pass. Every workspace mutex serializes writes at the per-workspace granularity, so two agents editing different files never contend with each other.

Portability is the whole point: any tool that can open a plain markdown file can edit these documents without DraftMesh installed at all. A conflicting merge always produces a marker rather than silently picking a winner, because losing an edit quietly is worse than surfacing a decision.

- First consideration: Frontmatter is treated as a single synthetic block so the delimiters and body travel together through the same parse pass.
- Second consideration: Portability is the whole point: any tool that can open a plain markdown file can edit these documents without DraftMesh installed at all.
  - A nested clarification worth keeping close to the point above.

## State Directory Layout (part 2)

Portability is the whole point: any tool that can open a plain markdown file can edit these documents without DraftMesh installed at all. A conflicting merge always produces a marker rather than silently picking a winner, because losing an edit quietly is worse than surfacing a decision.

The capture pipeline hashes file bytes before deciding whether a snapshot is needed, which closes the same-second data-loss window that a stat-cache comparison would miss. The daemon refuses to start against a corrupt state directory instead of guessing at recovery, and that refusal is a deliberate design choice, not an oversight.

- First consideration: Portability is the whole point: any tool that can open a plain markdown file can edit these documents without DraftMesh installed at all.
- Second consideration: The capture pipeline hashes file bytes before deciding whether a snapshot is needed, which closes the same-second data-loss window that a stat-cache comparison would miss.
  - A nested clarification worth keeping close to the point above.

```ts
function sectionCheck(id: number): boolean {
  return id % 2 === 0;
}
```

## Sync Engine Internals (part 3)

The capture pipeline hashes file bytes before deciding whether a snapshot is needed, which closes the same-second data-loss window that a stat-cache comparison would miss. The daemon refuses to start against a corrupt state directory instead of guessing at recovery, and that refusal is a deliberate design choice, not an oversight.

Every workspace mutex serializes writes at the per-workspace granularity, so two agents editing different files never contend with each other. Replica ingestion goes through a single public `notify(path)` seam so the in-suite tests never depend on real filesystem watcher timing.

- First consideration: The capture pipeline hashes file bytes before deciding whether a snapshot is needed, which closes the same-second data-loss window that a stat-cache comparison would miss.
- Second consideration: Every workspace mutex serializes writes at the per-workspace granularity, so two agents editing different files never contend with each other.
  - A nested clarification worth keeping close to the point above.

| Metric | Value |
| :----- | ----: |
| captures | 1016 |
| conflicts | 2 |

## Merge Conflict Handling (part 3)

Every workspace mutex serializes writes at the per-workspace granularity, so two agents editing different files never contend with each other. Replica ingestion goes through a single public `notify(path)` seam so the in-suite tests never depend on real filesystem watcher timing.

A conflicting merge always produces a marker rather than silently picking a winner, because losing an edit quietly is worse than surfacing a decision. The `@draftmesh` marker envelope stays byte-preserved as an opaque island until a later phase teaches the editor to understand its contents structurally.

- First consideration: Every workspace mutex serializes writes at the per-workspace granularity, so two agents editing different files never contend with each other.
- Second consideration: A conflicting merge always produces a marker rather than silently picking a winner, because losing an edit quietly is worse than surfacing a decision.
  - A nested clarification worth keeping close to the point above.

## Watcher Event Pipeline (part 3)

A conflicting merge always produces a marker rather than silently picking a winner, because losing an edit quietly is worse than surfacing a decision. The `@draftmesh` marker envelope stays byte-preserved as an opaque island until a later phase teaches the editor to understand its contents structurally.

The daemon refuses to start against a corrupt state directory instead of guessing at recovery, and that refusal is a deliberate design choice, not an oversight. Frontmatter is treated as a single synthetic block so the delimiters and body travel together through the same parse pass.

- First consideration: A conflicting merge always produces a marker rather than silently picking a winner, because losing an edit quietly is worse than surfacing a decision.
- Second consideration: The daemon refuses to start against a corrupt state directory instead of guessing at recovery, and that refusal is a deliberate design choice, not an oversight.
  - A nested clarification worth keeping close to the point above.

## Capture Snapshot Lifecycle (part 3)

The daemon refuses to start against a corrupt state directory instead of guessing at recovery, and that refusal is a deliberate design choice, not an oversight. Frontmatter is treated as a single synthetic block so the delimiters and body travel together through the same parse pass.

Replica ingestion goes through a single public `notify(path)` seam so the in-suite tests never depend on real filesystem watcher timing. Portability is the whole point: any tool that can open a plain markdown file can edit these documents without DraftMesh installed at all.

- First consideration: The daemon refuses to start against a corrupt state directory instead of guessing at recovery, and that refusal is a deliberate design choice, not an oversight.
- Second consideration: Replica ingestion goes through a single public `notify(path)` seam so the in-suite tests never depend on real filesystem watcher timing.
  - A nested clarification worth keeping close to the point above.

## Workspace Bootstrapping (part 3)

Replica ingestion goes through a single public `notify(path)` seam so the in-suite tests never depend on real filesystem watcher timing. Portability is the whole point: any tool that can open a plain markdown file can edit these documents without DraftMesh installed at all.

The `@draftmesh` marker envelope stays byte-preserved as an opaque island until a later phase teaches the editor to understand its contents structurally. The capture pipeline hashes file bytes before deciding whether a snapshot is needed, which closes the same-second data-loss window that a stat-cache comparison would miss.

- First consideration: Replica ingestion goes through a single public `notify(path)` seam so the in-suite tests never depend on real filesystem watcher timing.
- Second consideration: The `@draftmesh` marker envelope stays byte-preserved as an opaque island until a later phase teaches the editor to understand its contents structurally.
  - A nested clarification worth keeping close to the point above.

| Metric | Value |
| :----- | ----: |
| captures | 1020 |
| conflicts | 6 |

```ts
function sectionCheck(id: number): boolean {
  return id % 2 === 0;
}
```

## Marker Envelope Format (part 3)

The `@draftmesh` marker envelope stays byte-preserved as an opaque island until a later phase teaches the editor to understand its contents structurally. The capture pipeline hashes file bytes before deciding whether a snapshot is needed, which closes the same-second data-loss window that a stat-cache comparison would miss.

Frontmatter is treated as a single synthetic block so the delimiters and body travel together through the same parse pass. Every workspace mutex serializes writes at the per-workspace granularity, so two agents editing different files never contend with each other.

- First consideration: The `@draftmesh` marker envelope stays byte-preserved as an opaque island until a later phase teaches the editor to understand its contents structurally.
- Second consideration: Frontmatter is treated as a single synthetic block so the delimiters and body travel together through the same parse pass.
  - A nested clarification worth keeping close to the point above.

## Replica Notification Flow (part 3)

Frontmatter is treated as a single synthetic block so the delimiters and body travel together through the same parse pass. Every workspace mutex serializes writes at the per-workspace granularity, so two agents editing different files never contend with each other.

Portability is the whole point: any tool that can open a plain markdown file can edit these documents without DraftMesh installed at all. A conflicting merge always produces a marker rather than silently picking a winner, because losing an edit quietly is worse than surfacing a decision.

- First consideration: Frontmatter is treated as a single synthetic block so the delimiters and body travel together through the same parse pass.
- Second consideration: Portability is the whole point: any tool that can open a plain markdown file can edit these documents without DraftMesh installed at all.
  - A nested clarification worth keeping close to the point above.

## State Directory Layout (part 3)

Portability is the whole point: any tool that can open a plain markdown file can edit these documents without DraftMesh installed at all. A conflicting merge always produces a marker rather than silently picking a winner, because losing an edit quietly is worse than surfacing a decision.

The capture pipeline hashes file bytes before deciding whether a snapshot is needed, which closes the same-second data-loss window that a stat-cache comparison would miss. The daemon refuses to start against a corrupt state directory instead of guessing at recovery, and that refusal is a deliberate design choice, not an oversight.

- First consideration: Portability is the whole point: any tool that can open a plain markdown file can edit these documents without DraftMesh installed at all.
- Second consideration: The capture pipeline hashes file bytes before deciding whether a snapshot is needed, which closes the same-second data-loss window that a stat-cache comparison would miss.
  - A nested clarification worth keeping close to the point above.

## Sync Engine Internals (part 4)

The capture pipeline hashes file bytes before deciding whether a snapshot is needed, which closes the same-second data-loss window that a stat-cache comparison would miss. The daemon refuses to start against a corrupt state directory instead of guessing at recovery, and that refusal is a deliberate design choice, not an oversight.

Every workspace mutex serializes writes at the per-workspace granularity, so two agents editing different files never contend with each other. Replica ingestion goes through a single public `notify(path)` seam so the in-suite tests never depend on real filesystem watcher timing.

- First consideration: The capture pipeline hashes file bytes before deciding whether a snapshot is needed, which closes the same-second data-loss window that a stat-cache comparison would miss.
- Second consideration: Every workspace mutex serializes writes at the per-workspace granularity, so two agents editing different files never contend with each other.
  - A nested clarification worth keeping close to the point above.

| Metric | Value |
| :----- | ----: |
| captures | 1024 |
| conflicts | 3 |

## Merge Conflict Handling (part 4)

Every workspace mutex serializes writes at the per-workspace granularity, so two agents editing different files never contend with each other. Replica ingestion goes through a single public `notify(path)` seam so the in-suite tests never depend on real filesystem watcher timing.

A conflicting merge always produces a marker rather than silently picking a winner, because losing an edit quietly is worse than surfacing a decision. The `@draftmesh` marker envelope stays byte-preserved as an opaque island until a later phase teaches the editor to understand its contents structurally.

- First consideration: Every workspace mutex serializes writes at the per-workspace granularity, so two agents editing different files never contend with each other.
- Second consideration: A conflicting merge always produces a marker rather than silently picking a winner, because losing an edit quietly is worse than surfacing a decision.
  - A nested clarification worth keeping close to the point above.

```ts
function sectionCheck(id: number): boolean {
  return id % 2 === 0;
}
```

## Watcher Event Pipeline (part 4)

A conflicting merge always produces a marker rather than silently picking a winner, because losing an edit quietly is worse than surfacing a decision. The `@draftmesh` marker envelope stays byte-preserved as an opaque island until a later phase teaches the editor to understand its contents structurally.

The daemon refuses to start against a corrupt state directory instead of guessing at recovery, and that refusal is a deliberate design choice, not an oversight. Frontmatter is treated as a single synthetic block so the delimiters and body travel together through the same parse pass.

- First consideration: A conflicting merge always produces a marker rather than silently picking a winner, because losing an edit quietly is worse than surfacing a decision.
- Second consideration: The daemon refuses to start against a corrupt state directory instead of guessing at recovery, and that refusal is a deliberate design choice, not an oversight.
  - A nested clarification worth keeping close to the point above.

## Capture Snapshot Lifecycle (part 4)

The daemon refuses to start against a corrupt state directory instead of guessing at recovery, and that refusal is a deliberate design choice, not an oversight. Frontmatter is treated as a single synthetic block so the delimiters and body travel together through the same parse pass.

Replica ingestion goes through a single public `notify(path)` seam so the in-suite tests never depend on real filesystem watcher timing. Portability is the whole point: any tool that can open a plain markdown file can edit these documents without DraftMesh installed at all.

- First consideration: The daemon refuses to start against a corrupt state directory instead of guessing at recovery, and that refusal is a deliberate design choice, not an oversight.
- Second consideration: Replica ingestion goes through a single public `notify(path)` seam so the in-suite tests never depend on real filesystem watcher timing.
  - A nested clarification worth keeping close to the point above.

## Workspace Bootstrapping (part 4)

Replica ingestion goes through a single public `notify(path)` seam so the in-suite tests never depend on real filesystem watcher timing. Portability is the whole point: any tool that can open a plain markdown file can edit these documents without DraftMesh installed at all.

The `@draftmesh` marker envelope stays byte-preserved as an opaque island until a later phase teaches the editor to understand its contents structurally. The capture pipeline hashes file bytes before deciding whether a snapshot is needed, which closes the same-second data-loss window that a stat-cache comparison would miss.

- First consideration: Replica ingestion goes through a single public `notify(path)` seam so the in-suite tests never depend on real filesystem watcher timing.
- Second consideration: The `@draftmesh` marker envelope stays byte-preserved as an opaque island until a later phase teaches the editor to understand its contents structurally.
  - A nested clarification worth keeping close to the point above.

| Metric | Value |
| :----- | ----: |
| captures | 1028 |
| conflicts | 0 |

## Marker Envelope Format (part 4)

The `@draftmesh` marker envelope stays byte-preserved as an opaque island until a later phase teaches the editor to understand its contents structurally. The capture pipeline hashes file bytes before deciding whether a snapshot is needed, which closes the same-second data-loss window that a stat-cache comparison would miss.

Frontmatter is treated as a single synthetic block so the delimiters and body travel together through the same parse pass. Every workspace mutex serializes writes at the per-workspace granularity, so two agents editing different files never contend with each other.

- First consideration: The `@draftmesh` marker envelope stays byte-preserved as an opaque island until a later phase teaches the editor to understand its contents structurally.
- Second consideration: Frontmatter is treated as a single synthetic block so the delimiters and body travel together through the same parse pass.
  - A nested clarification worth keeping close to the point above.

## Replica Notification Flow (part 4)

Frontmatter is treated as a single synthetic block so the delimiters and body travel together through the same parse pass. Every workspace mutex serializes writes at the per-workspace granularity, so two agents editing different files never contend with each other.

Portability is the whole point: any tool that can open a plain markdown file can edit these documents without DraftMesh installed at all. A conflicting merge always produces a marker rather than silently picking a winner, because losing an edit quietly is worse than surfacing a decision.

- First consideration: Frontmatter is treated as a single synthetic block so the delimiters and body travel together through the same parse pass.
- Second consideration: Portability is the whole point: any tool that can open a plain markdown file can edit these documents without DraftMesh installed at all.
  - A nested clarification worth keeping close to the point above.

```ts
function sectionCheck(id: number): boolean {
  return id % 2 === 0;
}
```

## State Directory Layout (part 4)

Portability is the whole point: any tool that can open a plain markdown file can edit these documents without DraftMesh installed at all. A conflicting merge always produces a marker rather than silently picking a winner, because losing an edit quietly is worse than surfacing a decision.

The capture pipeline hashes file bytes before deciding whether a snapshot is needed, which closes the same-second data-loss window that a stat-cache comparison would miss. The daemon refuses to start against a corrupt state directory instead of guessing at recovery, and that refusal is a deliberate design choice, not an oversight.

- First consideration: Portability is the whole point: any tool that can open a plain markdown file can edit these documents without DraftMesh installed at all.
- Second consideration: The capture pipeline hashes file bytes before deciding whether a snapshot is needed, which closes the same-second data-loss window that a stat-cache comparison would miss.
  - A nested clarification worth keeping close to the point above.

## Sync Engine Internals (part 5)

The capture pipeline hashes file bytes before deciding whether a snapshot is needed, which closes the same-second data-loss window that a stat-cache comparison would miss. The daemon refuses to start against a corrupt state directory instead of guessing at recovery, and that refusal is a deliberate design choice, not an oversight.

Every workspace mutex serializes writes at the per-workspace granularity, so two agents editing different files never contend with each other. Replica ingestion goes through a single public `notify(path)` seam so the in-suite tests never depend on real filesystem watcher timing.

- First consideration: The capture pipeline hashes file bytes before deciding whether a snapshot is needed, which closes the same-second data-loss window that a stat-cache comparison would miss.
- Second consideration: Every workspace mutex serializes writes at the per-workspace granularity, so two agents editing different files never contend with each other.
  - A nested clarification worth keeping close to the point above.

| Metric | Value |
| :----- | ----: |
| captures | 1032 |
| conflicts | 4 |

## Merge Conflict Handling (part 5)

Every workspace mutex serializes writes at the per-workspace granularity, so two agents editing different files never contend with each other. Replica ingestion goes through a single public `notify(path)` seam so the in-suite tests never depend on real filesystem watcher timing.

A conflicting merge always produces a marker rather than silently picking a winner, because losing an edit quietly is worse than surfacing a decision. The `@draftmesh` marker envelope stays byte-preserved as an opaque island until a later phase teaches the editor to understand its contents structurally.

- First consideration: Every workspace mutex serializes writes at the per-workspace granularity, so two agents editing different files never contend with each other.
- Second consideration: A conflicting merge always produces a marker rather than silently picking a winner, because losing an edit quietly is worse than surfacing a decision.
  - A nested clarification worth keeping close to the point above.

## Watcher Event Pipeline (part 5)

A conflicting merge always produces a marker rather than silently picking a winner, because losing an edit quietly is worse than surfacing a decision. The `@draftmesh` marker envelope stays byte-preserved as an opaque island until a later phase teaches the editor to understand its contents structurally.

The daemon refuses to start against a corrupt state directory instead of guessing at recovery, and that refusal is a deliberate design choice, not an oversight. Frontmatter is treated as a single synthetic block so the delimiters and body travel together through the same parse pass.

- First consideration: A conflicting merge always produces a marker rather than silently picking a winner, because losing an edit quietly is worse than surfacing a decision.
- Second consideration: The daemon refuses to start against a corrupt state directory instead of guessing at recovery, and that refusal is a deliberate design choice, not an oversight.
  - A nested clarification worth keeping close to the point above.

## Capture Snapshot Lifecycle (part 5)

The daemon refuses to start against a corrupt state directory instead of guessing at recovery, and that refusal is a deliberate design choice, not an oversight. Frontmatter is treated as a single synthetic block so the delimiters and body travel together through the same parse pass.

Replica ingestion goes through a single public `notify(path)` seam so the in-suite tests never depend on real filesystem watcher timing. Portability is the whole point: any tool that can open a plain markdown file can edit these documents without DraftMesh installed at all.

- First consideration: The daemon refuses to start against a corrupt state directory instead of guessing at recovery, and that refusal is a deliberate design choice, not an oversight.
- Second consideration: Replica ingestion goes through a single public `notify(path)` seam so the in-suite tests never depend on real filesystem watcher timing.
  - A nested clarification worth keeping close to the point above.

```ts
function sectionCheck(id: number): boolean {
  return id % 2 === 0;
}
```

## Workspace Bootstrapping (part 5)

Replica ingestion goes through a single public `notify(path)` seam so the in-suite tests never depend on real filesystem watcher timing. Portability is the whole point: any tool that can open a plain markdown file can edit these documents without DraftMesh installed at all.

The `@draftmesh` marker envelope stays byte-preserved as an opaque island until a later phase teaches the editor to understand its contents structurally. The capture pipeline hashes file bytes before deciding whether a snapshot is needed, which closes the same-second data-loss window that a stat-cache comparison would miss.

- First consideration: Replica ingestion goes through a single public `notify(path)` seam so the in-suite tests never depend on real filesystem watcher timing.
- Second consideration: The `@draftmesh` marker envelope stays byte-preserved as an opaque island until a later phase teaches the editor to understand its contents structurally.
  - A nested clarification worth keeping close to the point above.

| Metric | Value |
| :----- | ----: |
| captures | 1036 |
| conflicts | 1 |

## Marker Envelope Format (part 5)

The `@draftmesh` marker envelope stays byte-preserved as an opaque island until a later phase teaches the editor to understand its contents structurally. The capture pipeline hashes file bytes before deciding whether a snapshot is needed, which closes the same-second data-loss window that a stat-cache comparison would miss.

Frontmatter is treated as a single synthetic block so the delimiters and body travel together through the same parse pass. Every workspace mutex serializes writes at the per-workspace granularity, so two agents editing different files never contend with each other.

- First consideration: The `@draftmesh` marker envelope stays byte-preserved as an opaque island until a later phase teaches the editor to understand its contents structurally.
- Second consideration: Frontmatter is treated as a single synthetic block so the delimiters and body travel together through the same parse pass.
  - A nested clarification worth keeping close to the point above.

## Replica Notification Flow (part 5)

Frontmatter is treated as a single synthetic block so the delimiters and body travel together through the same parse pass. Every workspace mutex serializes writes at the per-workspace granularity, so two agents editing different files never contend with each other.

Portability is the whole point: any tool that can open a plain markdown file can edit these documents without DraftMesh installed at all. A conflicting merge always produces a marker rather than silently picking a winner, because losing an edit quietly is worse than surfacing a decision.

- First consideration: Frontmatter is treated as a single synthetic block so the delimiters and body travel together through the same parse pass.
- Second consideration: Portability is the whole point: any tool that can open a plain markdown file can edit these documents without DraftMesh installed at all.
  - A nested clarification worth keeping close to the point above.

## State Directory Layout (part 5)

Portability is the whole point: any tool that can open a plain markdown file can edit these documents without DraftMesh installed at all. A conflicting merge always produces a marker rather than silently picking a winner, because losing an edit quietly is worse than surfacing a decision.

The capture pipeline hashes file bytes before deciding whether a snapshot is needed, which closes the same-second data-loss window that a stat-cache comparison would miss. The daemon refuses to start against a corrupt state directory instead of guessing at recovery, and that refusal is a deliberate design choice, not an oversight.

- First consideration: Portability is the whole point: any tool that can open a plain markdown file can edit these documents without DraftMesh installed at all.
- Second consideration: The capture pipeline hashes file bytes before deciding whether a snapshot is needed, which closes the same-second data-loss window that a stat-cache comparison would miss.
  - A nested clarification worth keeping close to the point above.

## Sync Engine Internals (part 6)

The capture pipeline hashes file bytes before deciding whether a snapshot is needed, which closes the same-second data-loss window that a stat-cache comparison would miss. The daemon refuses to start against a corrupt state directory instead of guessing at recovery, and that refusal is a deliberate design choice, not an oversight.

Every workspace mutex serializes writes at the per-workspace granularity, so two agents editing different files never contend with each other. Replica ingestion goes through a single public `notify(path)` seam so the in-suite tests never depend on real filesystem watcher timing.

- First consideration: The capture pipeline hashes file bytes before deciding whether a snapshot is needed, which closes the same-second data-loss window that a stat-cache comparison would miss.
- Second consideration: Every workspace mutex serializes writes at the per-workspace granularity, so two agents editing different files never contend with each other.
  - A nested clarification worth keeping close to the point above.

| Metric | Value |
| :----- | ----: |
| captures | 1040 |
| conflicts | 5 |

```ts
function sectionCheck(id: number): boolean {
  return id % 2 === 0;
}
```

## Merge Conflict Handling (part 6)

Every workspace mutex serializes writes at the per-workspace granularity, so two agents editing different files never contend with each other. Replica ingestion goes through a single public `notify(path)` seam so the in-suite tests never depend on real filesystem watcher timing.

A conflicting merge always produces a marker rather than silently picking a winner, because losing an edit quietly is worse than surfacing a decision. The `@draftmesh` marker envelope stays byte-preserved as an opaque island until a later phase teaches the editor to understand its contents structurally.

- First consideration: Every workspace mutex serializes writes at the per-workspace granularity, so two agents editing different files never contend with each other.
- Second consideration: A conflicting merge always produces a marker rather than silently picking a winner, because losing an edit quietly is worse than surfacing a decision.
  - A nested clarification worth keeping close to the point above.

## Watcher Event Pipeline (part 6)

A conflicting merge always produces a marker rather than silently picking a winner, because losing an edit quietly is worse than surfacing a decision. The `@draftmesh` marker envelope stays byte-preserved as an opaque island until a later phase teaches the editor to understand its contents structurally.

The daemon refuses to start against a corrupt state directory instead of guessing at recovery, and that refusal is a deliberate design choice, not an oversight. Frontmatter is treated as a single synthetic block so the delimiters and body travel together through the same parse pass.

- First consideration: A conflicting merge always produces a marker rather than silently picking a winner, because losing an edit quietly is worse than surfacing a decision.
- Second consideration: The daemon refuses to start against a corrupt state directory instead of guessing at recovery, and that refusal is a deliberate design choice, not an oversight.
  - A nested clarification worth keeping close to the point above.

## Capture Snapshot Lifecycle (part 6)

The daemon refuses to start against a corrupt state directory instead of guessing at recovery, and that refusal is a deliberate design choice, not an oversight. Frontmatter is treated as a single synthetic block so the delimiters and body travel together through the same parse pass.

Replica ingestion goes through a single public `notify(path)` seam so the in-suite tests never depend on real filesystem watcher timing. Portability is the whole point: any tool that can open a plain markdown file can edit these documents without DraftMesh installed at all.

- First consideration: The daemon refuses to start against a corrupt state directory instead of guessing at recovery, and that refusal is a deliberate design choice, not an oversight.
- Second consideration: Replica ingestion goes through a single public `notify(path)` seam so the in-suite tests never depend on real filesystem watcher timing.
  - A nested clarification worth keeping close to the point above.

## Workspace Bootstrapping (part 6)

Replica ingestion goes through a single public `notify(path)` seam so the in-suite tests never depend on real filesystem watcher timing. Portability is the whole point: any tool that can open a plain markdown file can edit these documents without DraftMesh installed at all.

The `@draftmesh` marker envelope stays byte-preserved as an opaque island until a later phase teaches the editor to understand its contents structurally. The capture pipeline hashes file bytes before deciding whether a snapshot is needed, which closes the same-second data-loss window that a stat-cache comparison would miss.

- First consideration: Replica ingestion goes through a single public `notify(path)` seam so the in-suite tests never depend on real filesystem watcher timing.
- Second consideration: The `@draftmesh` marker envelope stays byte-preserved as an opaque island until a later phase teaches the editor to understand its contents structurally.
  - A nested clarification worth keeping close to the point above.

| Metric | Value |
| :----- | ----: |
| captures | 1044 |
| conflicts | 2 |

## Marker Envelope Format (part 6)

The `@draftmesh` marker envelope stays byte-preserved as an opaque island until a later phase teaches the editor to understand its contents structurally. The capture pipeline hashes file bytes before deciding whether a snapshot is needed, which closes the same-second data-loss window that a stat-cache comparison would miss.

Frontmatter is treated as a single synthetic block so the delimiters and body travel together through the same parse pass. Every workspace mutex serializes writes at the per-workspace granularity, so two agents editing different files never contend with each other.

- First consideration: The `@draftmesh` marker envelope stays byte-preserved as an opaque island until a later phase teaches the editor to understand its contents structurally.
- Second consideration: Frontmatter is treated as a single synthetic block so the delimiters and body travel together through the same parse pass.
  - A nested clarification worth keeping close to the point above.

```ts
function sectionCheck(id: number): boolean {
  return id % 2 === 0;
}
```

## Replica Notification Flow (part 6)

Frontmatter is treated as a single synthetic block so the delimiters and body travel together through the same parse pass. Every workspace mutex serializes writes at the per-workspace granularity, so two agents editing different files never contend with each other.

Portability is the whole point: any tool that can open a plain markdown file can edit these documents without DraftMesh installed at all. A conflicting merge always produces a marker rather than silently picking a winner, because losing an edit quietly is worse than surfacing a decision.

- First consideration: Frontmatter is treated as a single synthetic block so the delimiters and body travel together through the same parse pass.
- Second consideration: Portability is the whole point: any tool that can open a plain markdown file can edit these documents without DraftMesh installed at all.
  - A nested clarification worth keeping close to the point above.

This closing paragraph exists purely as plain, editable prose so the round-trip harness always has a safe place to make an edit near the end of a long document.
