---
title: Weekly Sync Digest
week: 2026-06-22
authors:
  - maya
  - theo
metrics:
  captures: 1842
  conflicts: 6
---

# Weekly Sync Digest

This week's digest covers merge activity across every connected workspace.
Overall health stayed green <!--@draftmesh{"type":"comment","id":"c-9","author":"maya","payload":{"text":"double check the conflict count"}}--> with only a handful of conflicts requiring manual resolution.

## Conflict Summary

| Workspace   | Conflicts | Resolved by |
| :---------- | --------: | :---------- |
| acme-docs   |         4 | auto-merge  |
| beta-notes  |         2 | maya        |

## Notable Changes

- Capture now hashes file bytes instead of trusting the stat cache, closing a
  same-second data-loss window.
  - This was the fix that mattered most this week.
- The daemon refuses to start against a corrupt state directory rather than
  guessing.

> Reminder: `capture.git` must never live inside the workspace's own `.git`
> directory — see ADR-004 for the reasoning.

```ts
function shouldRecapture(prev: Snapshot, next: Snapshot): boolean {
  return !bytesEqual(prev.hash, next.hash);
}
```

This closing paragraph ends with a hard break before the digest wraps up.  
Trailing whitespace above is intentional and must survive the round trip.
