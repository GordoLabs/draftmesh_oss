import { describe, it, expect } from "vitest";
import {
  AGENT_CREDENTIAL_REJECTED_MESSAGE,
  messageFor,
  syncMessage,
  STATIC_MESSAGES,
} from "../src/messages.js";
import { classifyError, type SyncAction } from "../src/error-policy.js";
import type { SyncErrorCode } from "../src/errors.js";

const GIT_VOCAB = /\b(git|push|pushed|fast-forward|forward|HEAD|hash|branch|commit|commits|merge conflict|rebase)\b/i;

describe("syncMessage", () => {
  it("reauth returns correct string", () => {
    expect(syncMessage("reauth")).toBe("Please sign in again to continue");
  });

  it("forbidden returns correct string", () => {
    expect(syncMessage("forbidden")).toBe("You don't have access to do that");
  });

  it("not_found returns correct string", () => {
    expect(syncMessage("not_found")).toBe("Not found");
  });

  it("gone returns correct string", () => {
    expect(syncMessage("gone")).toBe(
      "This link is no longer available — ask whoever shared it for a new one"
    );
  });

  it("repull_reapply returns correct string", () => {
    expect(syncMessage("repull_reapply")).toBe(
      "This document changed since you loaded it"
    );
  });

  it("#1581: the default reauth copy and every static message are hosted-only, with no sync or synced folder", () => {
    expect(messageFor("reauth")).toBe("Please sign in again to continue");
    for (const [action, message] of Object.entries(STATIC_MESSAGES)) {
      expect(message, action).not.toMatch(/\bsync/i);
    }
  });

  it("backoff_retry returns correct string", () => {
    expect(syncMessage("backoff_retry")).toBe("DraftMesh is busy right now. Try again shortly.");
  });

  it("retry_transient names only what a 5xx proves — not sync, not local persistence", () => {
    const msg = syncMessage("retry_transient");
    expect(msg).toBe(
      "Something went wrong on DraftMesh's end — that didn't go through. Try again in a moment."
    );
    // The two claims this string used to make. `server_error` answers every
    // route — an org invitation, a workspace registration, a guest READ — so
    // neither is knowable here. Covered generically below as well; pinned here
    // because this action is where both claims lived.
    expect(msg.toLowerCase()).not.toContain("saved locally");
    expect(msg.toLowerCase()).not.toContain("sync is temporarily unavailable");
  });

  it("recover_base states the recovery and leaves the outcome to the surface", () => {
    const msg = syncMessage("recover_base");
    // #1244: base_required means no base was sent, never that the document moved.
    expect(msg).toBe(
      "A base version is required to change a document that already exists. Read the latest version, then send its version as the base with your change."
    );
    expect(msg.toLowerCase()).not.toContain("moved on");
    // FG-002: a permanent write rejection must NEVER claim the work was saved.
    expect(msg.toLowerCase()).not.toContain("saved locally");
  });

  it("fix_request says only that the request was refused — no caller assumed", () => {
    const msg = syncMessage("fix_request");
    expect(msg).toBe("That request was rejected — sending it again unchanged won't help.");
    expect(msg.toLowerCase()).not.toContain("saved locally");
    // `bad_request` is the catch-all 400: it answers an MCP client's first
    // handshake packet and a guest read as readily as a document save. The old
    // copy told both that their changes weren't saved and to reload a document
    // they had never opened.
    expect(msg.toLowerCase()).not.toContain("your changes");
    expect(msg.toLowerCase()).not.toContain("this document");
  });

  it("use_secure_transport names its own cause instead of borrowing bad_request's", () => {
    const msg = syncMessage("use_secure_transport");
    expect(msg).toBe("This endpoint requires a secure (HTTPS) connection.");
    // The whole point of the split: a reader must reach for the proxy config,
    // not the request body or the grant model.
    expect(msg.toLowerCase()).not.toContain("your changes");
  });

  it("choose_empty_folder returns correct string", () => {
    expect(syncMessage("choose_empty_folder")).toBe(
      "That folder already has files in it — choose an empty or new folder"
    );
  });

  it("contact_owner points at the workspace owner, not an admin or an outage (issue #707)", () => {
    const msg = syncMessage("contact_owner");
    expect(msg).toBe(
      "The owner of this workspace has turned this off or has not approved it. Ask them."
    );
    expect(msg.toLowerCase()).not.toContain("administrator");
    expect(msg).not.toBe(syncMessage("contact_admin"));
  });

  it("fix_resolution returns correct string", () => {
    expect(syncMessage("fix_resolution")).toBe(
      "Resolution is invalid — check your choices and try again"
    );
  });

  it("too_large with limitMb returns interpolated string", () => {
    expect(syncMessage("too_large", { limitMb: 5 })).toBe(
      "Document exceeds the size limit (5 MB)"
    );
  });

  it("too_large without params throws", () => {
    expect(() => syncMessage("too_large")).toThrow();
  });

  it("too_large with undefined limitMb throws", () => {
    expect(() => syncMessage("too_large", {})).toThrow();
  });
});

describe("banned-vocabulary guard", () => {
  const staticEntries = Object.entries(STATIC_MESSAGES) as [
    Exclude<SyncAction, "too_large">,
    string
  ][];

  for (const [action, message] of staticEntries) {
    it(`STATIC_MESSAGES.${action} contains no engineering vocabulary`, () => {
      expect(
        GIT_VOCAB.test(message),
        `"${message}" contains banned engineering vocabulary`
      ).toBe(false);
    });
  }
});

// ---------------------------------------------------------------------------
// The honesty invariant (see error-policy.ts). These strings answer EVERY route
// in the daemon and the cloud host, so a message may only assert what the error
// code itself proves. Two families of claim are therefore unprovable here and
// banned outright:
//
//   * local persistence — "your work is saved locally", "DraftMesh saved your
//     changes". A failed org invitation told its sender the first of these.
//     Whether a buffer survived is a fact about the CALLER, and only the
//     surface still holding that buffer may state it.
//   * a sync outage — "Sync is temporarily unavailable" — for a code that also
//     answers admin mutations, guest reads and workspace registration.
//
// This runs over the whole table rather than over the one action that broke, on
// purpose: this bug has now arrived twice by different routes, and a
// table-driven guard catches the third one in a message nobody re-read.
//
// Scope note: `backoff_retry` says "Sync is busy" and passes, because a 429 on
// a non-sync route is the wrong-LAYER half of this cluster (sibling issue), not
// the false-claim half. Widen the second regex there, not here.
// ---------------------------------------------------------------------------
describe("honesty guard: no message claims persistence or a sync outage", () => {
  const PERSISTENCE_CLAIM =
    /saved locally|saved on this|kept locally|stored locally|saved your changes|will sync when/i;
  const SYNC_OUTAGE_CLAIM = /sync is (temporarily )?unavailable/i;

  const staticEntries = Object.entries(STATIC_MESSAGES) as [
    Exclude<SyncAction, "too_large">,
    string
  ][];

  for (const [action, message] of staticEntries) {
    it(`STATIC_MESSAGES.${action} claims nothing about what survived locally`, () => {
      expect(
        PERSISTENCE_CLAIM.test(message),
        `"${message}" claims local persistence, which an error code cannot prove`
      ).toBe(false);
    });

    it(`STATIC_MESSAGES.${action} does not report a sync outage`, () => {
      expect(
        SYNC_OUTAGE_CLAIM.test(message),
        `"${message}" blames sync, but this code answers admin, guest and read routes too`
      ).toBe(false);
    });
  }
});

// ---------------------------------------------------------------------------
// The layer invariant (see error-policy.ts).
//
// Some codes belong to document logic — a stale save, an orphaned marker — and
// their copy may name a document, because only a document caller can reach
// them. The codes below are the opposite: they are raised by the transport
// gate, the router and the body parser, BEFORE anything knows what the caller
// wanted. Every route emits them. So their copy may not assume the caller was
// editing a document.
//
// This is not hypothetical tidiness. `bad_request` answered an MCP client's
// first handshake packet with "Your changes weren't saved — reload this
// document", and answered a guest READ with the same.
//
// Scope note: `reauth` ("Please sign in again to sync") and `backoff_retry`
// ("Sync is busy") are universal codes that pass this guard but still name a
// feature the caller may not be using. That is the sync-outage claim, tracked
// with `backoff_retry` in the guard above — not the document assumption tested
// here.
// ---------------------------------------------------------------------------
describe("layer guard: universal codes assume no document caller", () => {
  const DOCUMENT_ASSUMPTION = /your changes|this document|reload this|your edits|your work/i;

  // Codes any layer can raise, with the action each maps to. Written as codes
  // rather than actions so the mapping itself is asserted: if `bad_request`
  // were ever re-pointed at a document-shaped action, this list would drag the
  // new action under the guard automatically.
  const UNIVERSAL: SyncErrorCode[] = [
    "bad_request",
    "insecure_transport",
    "server_error",
    "not_found",
    "unauthorized",
    "forbidden",
    "rate_limited",
  ];

  for (const code of UNIVERSAL) {
    it(`${code} answers without assuming the caller was editing a document`, () => {
      const message = syncMessage(classifyError(code).action);
      expect(
        DOCUMENT_ASSUMPTION.test(message),
        `"${message}" assumes a document caller, but ${code} also answers transport gates, guest reads and MCP handshakes`
      ).toBe(false);
    });
  }
});

// Issue #440: an agent credential rejected at an agent door was told "Please
// sign in again to sync" — copy written for a person's sync client, sent to a
// bearer token that has nobody to sign in and nothing to sync.
describe("messageFor: agent-credential audience", () => {
  it("gives the agent door's 401 its own sentence, naming every indistinguishable cause", () => {
    const message = messageFor(classifyError("unauthorized").action, "agent_credential");
    expect(message).toBe(AGENT_CREDENTIAL_REJECTED_MESSAGE);
    for (const cause of ["invalid", "expired", "revoked", "disabled", "admin"]) {
      expect(message).toContain(cause);
    }
    expect(message).not.toMatch(/sync|sign in/i);
    expect(GIT_VOCAB.test(message)).toBe(false);
  });

  it("leaves the human sync client's copy, and every other action, unchanged", () => {
    expect(messageFor("reauth")).toBe("Please sign in again to continue");
    expect(messageFor("reauth", "sync_client")).toBe(syncMessage("reauth"));
    for (const action of Object.keys(STATIC_MESSAGES) as Exclude<SyncAction, "too_large">[]) {
      if (action === "reauth") continue;
      expect(messageFor(action, "agent_credential"), action).toBe(syncMessage(action));
    }
    expect(messageFor("too_large", "agent_credential", { limitMb: 5 })).toBe(
      syncMessage("too_large", { limitMb: 5 })
    );
  });
});
