// Issue #45 T2: an approval write must be legible in version history as a
// decision, not an ordinary edit. Classification rides on the daemon-stamped
// commit message; builder and parser live together so they cannot drift.

import { describe, expect, it } from "vitest";
import type { VersionBackend, VersionEntry } from "@draftmesh/engine/version/backend";
import {
  approvalCommitMessage,
  parseApprovalCommitMessage,
} from "@draftmesh/engine/docs/approval-commit-message";
import { loadVersionHistory } from "@draftmesh/engine/history/version-history";

const NOW = new Date(2026, 7, 15, 12, 0, 0).getTime();

describe("approvalCommitMessage round-trip", () => {
  it("recognizes exactly what the builder writes, both decisions", () => {
    expect(
      parseApprovalCommitMessage(approvalCommitMessage("approved", "docs/plan.md", "ab12cd34", "Dana"))
    ).toEqual({ decision: "approved" });
    expect(
      parseApprovalCommitMessage(
        approvalCommitMessage("changes_requested", "docs/plan.md", "ab12cd34", "Raj")
      )
    ).toEqual({ decision: "changes_requested" });
  });

  it("survives awkward paths and author names", () => {
    // A path containing the separator text and a name containing " by " must
    // still classify — only the decision is extracted, never the path/name.
    const msg = approvalCommitMessage("approved", "notes/a @ b by c.md", "deadbeef", "X by Y @ Z");
    expect(parseApprovalCommitMessage(msg)).toEqual({ decision: "approved" });
  });

  it("rejects every other message the daemon writes", () => {
    expect(parseApprovalCommitMessage("auto: save")).toBeNull();
    expect(parseApprovalCommitMessage("accept suggestion s-1 by Dana")).toBeNull();
    expect(parseApprovalCommitMessage("reject suggestion s-1 by Dana")).toBeNull();
    expect(parseApprovalCommitMessage(null)).toBeNull();
    expect(parseApprovalCommitMessage("")).toBeNull();
    // Prose that starts the same way but lacks the hash8 separator.
    expect(parseApprovalCommitMessage("approve docs/plan.md quickly by Dana")).toBeNull();
    expect(parseApprovalCommitMessage("approve docs/plan.md @ nothex99x by Dana")).toBeNull();
  });
});

function fakeBackend(entries: VersionEntry[]): VersionBackend {
  return {
    async log() {
      return { entries, nextCursor: null };
    },
    async diff() {
      return [{ path: "docs/plan.md", status: "modified" as const }];
    },
    async commit() {
      return "x";
    },
    async head() {
      return null;
    },
    async snapshot() {
      return {};
    },
    async parentOf() {
      return null;
    },
  };
}

describe("loadVersionHistory approval classification", () => {
  it("marks approval-message versions with kind + decision, leaves edits untouched", async () => {
    const backend = fakeBackend([
      {
        id: "v3",
        message: approvalCommitMessage("changes_requested", "docs/plan.md", "ab12cd34", "Raj"),
        createdAt: new Date(NOW).toISOString(),
        authorName: "Raj",
      },
      {
        id: "v2",
        message: approvalCommitMessage("approved", "docs/plan.md", "ab12cd34", "Dana"),
        createdAt: new Date(NOW).toISOString(),
        authorName: "Dana",
      },
      {
        id: "v1",
        message: "auto: save",
        createdAt: new Date(NOW).toISOString(),
        authorName: "Dana",
      },
    ]);

    const page = await loadVersionHistory(backend, { pageSize: 10, now: NOW });

    expect(page.items.length).toBe(3);
    expect(page.items[0]!.kind).toBe("approval");
    expect(page.items[0]!.decision).toBe("changes_requested");
    expect(page.items[1]!.kind).toBe("approval");
    expect(page.items[1]!.decision).toBe("approved");
    expect(page.items[2]!.kind).toBeUndefined();
    expect(page.items[2]!.decision).toBeUndefined();
    // Issue #432: whatChanged names the decision too, so a reader that only
    // has the sentence (MCP `read_history`, an older client) no longer sees a
    // sign-off as "Edited". `kind`/`decision` stay the structured signal.
    // (The oldest entry is the root commit and labels as "Saved version".)
    expect(page.items[0]!.whatChanged).toBe("Requested changes on docs/plan.md");
    expect(page.items[1]!.whatChanged).toBe("Signed off on docs/plan.md");
    expect(page.items[2]!.whatChanged).toBe("Saved version");
  });

  it("classifies on the path-filtered walk too", async () => {
    const backend = fakeBackend([
      {
        id: "v2",
        message: approvalCommitMessage("approved", "docs/plan.md", "ab12cd34", "Dana"),
        createdAt: new Date(NOW).toISOString(),
        authorName: "Dana",
      },
      {
        id: "v1",
        message: "auto: save",
        createdAt: new Date(NOW).toISOString(),
        authorName: "Dana",
      },
    ]);
    // No pathOidAt on the fake — the filtered walk falls back to full diffs,
    // which report docs/plan.md modified for every pair.
    const page = await loadVersionHistory(backend, {
      pageSize: 10,
      now: NOW,
      path: "docs/plan.md",
    });

    const v2 = page.items.find((i) => i.versionId === "v2");
    expect(v2).toBeDefined();
    expect(v2!.kind).toBe("approval");
    expect(v2!.decision).toBe("approved");
  });
});

describe("computeApproval writes a classifiable message", () => {
  it("round-trips through the classifier from the real compute", async () => {
    const { computeApproval } = await import("@draftmesh/engine/docs/marker-ops");
    const stamp = {
      marker: { author: "Dana", principalId: "p1", principalKind: "user" as const },
      commitAuthor: { name: "Dana", email: "local-p1@draftmesh.local" },
      usedFallback: false,
    };
    const computed = computeApproval(
      "# Plan\n",
      "docs/plan.md",
      { decision: "approved", baseVersionId: "base1" },
      stamp
    );
    expect(computed.ok).toBe(true);
    if (computed.ok) {
      expect(parseApprovalCommitMessage(computed.commitMessage)).toEqual({ decision: "approved" });
    }
  });
});
