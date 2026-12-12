import { describe, expect, it } from "vitest";
import { createApprovalOpStore, approvalsPath, mintedApprovalSeat } from "../src/workspaces/approval-op-store";
import { approvalFailureMessage } from "../src/workspaces/approval-failure-message";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const OK_BODY = { versionId: "v2", approvals: [], contentHash: "sha256:aaa" };
const DOC_BODY_SAME_HASH = { content: "x\n", markers: [], degradedCount: 0, duplicateIdCount: 0, versionId: "v9", contentHash: "sha256:aaa" };
const DOC_BODY_NEW_HASH = { ...DOC_BODY_SAME_HASH, contentHash: "sha256:bbb" };
const ENVELOPE_412 = { code: "precondition_failed", message: "stale" };
/**
 * A COMPLETE envelope, unlike the partial one above — `isErrorEnvelope` is a
 * strict shape check, and the partial body deliberately fails it (a 412 is
 * detected by its status, never by its body parsing). The changes-requested
 * second-stale arm is the one place the 412's body is carried into the reported
 * failure, so it needs the real thing to assert against.
 */
const FULL_ENVELOPE_412 = {
  code: "precondition_failed",
  action: "repull_reapply",
  message: "This document changed since you opened it.",
  retryable: false,
};

describe("approval op store (feat-2026-07-16-signoff)", () => {
  it("POSTs to …/approvals and succeeds on 200", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const store = createApprovalOpStore({
      request: async (path, init) => {
        calls.push({ path, body: init?.body !== undefined ? JSON.parse(init.body as string) : undefined });
        return jsonResponse(200, OK_BODY);
      },
    });
    await store.submit({ ws: "w1", path: "a/plan.md", decision: "approved", baseVersionId: "v1", expectedContentHash: "sha256:aaa" });
    expect(calls[0]!.path).toBe(approvalsPath("w1", "a/plan.md"));
    expect(calls[0]!.body).toEqual({ decision: "approved", baseVersionId: "v1" });
    const s = store.getState();
    expect(s.status).toBe("succeeded");
    if (s.status === "succeeded") {
      expect(s.versionId).toBe("v2");
      expect(s.contentHash).toBe("sha256:aaa");
    }
  });

  // Issue #887 D10.4: the response's `approvals` is every approval in the
  // document; only the one THIS write minted decides the seat.
  describe("reviewer-seat stamp on the minted approval", () => {
    function approvalMarker(over: { id: string; timestamp: string; decision?: string; seat?: string }): unknown {
      return {
        type: "approval",
        id: over.id,
        author: "x",
        timestamp: over.timestamp,
        status: "open",
        replies: [],
        payload: {
          decision: over.decision ?? "approved",
          contentHash: "sha256:aaa",
          versionId: "v1",
          ...(over.seat === undefined ? {} : { seat: over.seat }),
        },
        spliceByteOffset: 0,
      };
    }
    async function submitWith(approvals: unknown[], decision: "approved" | "changes_requested" = "approved", markerId?: string) {
      const store = createApprovalOpStore({
        request: async () => jsonResponse(200, { ...OK_BODY, approvals, ...(markerId === undefined ? {} : { markerId }) }),
      });
      await store.submit({ ws: "w1", path: "a/plan.md", decision, baseVersionId: "v1", expectedContentHash: "sha256:aaa" });
      return store.getState();
    }

    for (const decision of ["approved", "changes_requested"] as const) {
      it(`selects our reviewer ID despite another author's future timestamp (${decision})`, async () => {
        const s = await submitWith([
          approvalMarker({ id: "a-mine", timestamp: "2020-01-01T00:00:00.000Z", seat: "reviewer", decision }),
          approvalMarker({ id: "a-theirs", timestamp: "2099-01-01T00:00:00.000Z", decision }),
        ], decision, "a-mine");
        expect(s).toMatchObject({ status: "succeeded", seat: "reviewer" });
      });

      it(`selects our author ID despite another reviewer's future timestamp (${decision})`, async () => {
        const s = await submitWith([
          approvalMarker({ id: "a-theirs", timestamp: "2099-01-01T00:00:00.000Z", seat: "reviewer", decision }),
          approvalMarker({ id: "a-mine", timestamp: "2020-01-01T00:00:00.000Z", decision }),
        ], decision, "a-mine");
        expect(s.status).toBe("succeeded");
        expect("seat" in s).toBe(false);
      });
    }

    it("uses the named marker even when its timestamp is invalid", async () => {
      const s = await submitWith([
        approvalMarker({ id: "a-mine", timestamp: "invalid", seat: "reviewer" }),
        approvalMarker({ id: "a-theirs", timestamp: "2099-01-01T00:00:00.000Z" }),
      ], "approved", "a-mine");
      expect(s).toMatchObject({ status: "succeeded", seat: "reviewer" });
    });

    it("does not fall back to another marker when the named ID is missing or mismatches the decision", () => {
      const approvals = [approvalMarker({ id: "a-theirs", timestamp: "2099-01-01T00:00:00.000Z", seat: "reviewer" })];
      expect(mintedApprovalSeat({ markerId: "a-missing", approvals }, "approved")).toBeUndefined();
      expect(mintedApprovalSeat({ markerId: "a-theirs", approvals }, "changes_requested")).toBeUndefined();
    });

    for (const oursFirst of [true, false]) {
      for (const ourSeat of [undefined, "reviewer"] as const) {
        it(`disambiguates duplicate IDs by stamped principal (oursFirst=${oursFirst}, seat=${ourSeat})`, async () => {
          const mine = { ...(approvalMarker({ id: "a-shared", timestamp: "2020-01-01T00:00:00.000Z", ...(ourSeat ? { seat: ourSeat } : {}) }) as object), principalId: "p-mine" };
          const other = { ...(approvalMarker({ id: "a-shared", timestamp: "2099-01-01T00:00:00.000Z", ...(ourSeat ? {} : { seat: "reviewer" }) }) as object), principalId: "p-other" };
          const store = createApprovalOpStore({ request: async () => jsonResponse(200, {
            ...OK_BODY, markerId: "a-shared", markerPrincipalId: "p-mine", approvals: oursFirst ? [mine, other] : [other, mine],
          }) });
          await store.submit({ ws: "w1", path: "plan.md", decision: "approved", baseVersionId: "v1", expectedContentHash: "sha256:aaa" });
          expect(store.getState()).toMatchObject({ status: "succeeded" });
          expect((store.getState() as { seat?: string }).seat).toBe(ourSeat);
        });
      }
    }

    it("carries seat: reviewer when OUR newest marker is reviewer-stamped", async () => {
      const s = await submitWith([
        approvalMarker({ id: "a-old", timestamp: "2026-10-01T00:00:00.000Z" }),
        approvalMarker({ id: "a-mine", timestamp: "2026-10-05T00:00:00.000Z", seat: "reviewer" }),
      ]);
      expect(s).toMatchObject({ status: "succeeded", seat: "reviewer" });
    });

    it("never borrows ANOTHER reviewer's older stamp for an author's approval", async () => {
      const s = await submitWith([
        approvalMarker({ id: "a-mine", timestamp: "2026-10-05T00:00:00.000Z" }),
        approvalMarker({ id: "a-theirs", timestamp: "2026-10-01T00:00:00.000Z", seat: "reviewer" }),
      ]);
      expect(s.status).toBe("succeeded");
      expect("seat" in s).toBe(false);
    });

    it("an unstamped response leaves the success state exactly as it was", async () => {
      const s = await submitWith([]);
      expect(s).toEqual({ status: "succeeded", ws: "w1", path: "a/plan.md", decision: "approved", versionId: "v2", contentHash: "sha256:aaa" });
    });

    it("ignores a newer marker with a different decision than the one sent", async () => {
      expect(
        mintedApprovalSeat(
          {
            approvals: [
              approvalMarker({ id: "a-mine", timestamp: "2026-10-04T00:00:00.000Z", seat: "reviewer" }),
              approvalMarker({ id: "a-cr", timestamp: "2026-10-05T00:00:00.000Z", decision: "changes_requested" }),
            ],
          },
          "approved"
        )
      ).toBe("reviewer");
      expect(mintedApprovalSeat({ approvals: "nope" }, "approved")).toBeUndefined();
      expect(mintedApprovalSeat(null, "approved")).toBeUndefined();
    });
  });

  it("AC8: on 412 with UNCHANGED content hash, re-reads and retries exactly once with the fresh base", async () => {
    const posts: unknown[] = [];
    let postCount = 0;
    const store = createApprovalOpStore({
      request: async (path, init) => {
        if (init?.method === "POST") {
          postCount += 1;
          posts.push(JSON.parse(init.body as string));
          return postCount === 1 ? jsonResponse(412, ENVELOPE_412) : jsonResponse(200, OK_BODY);
        }
        return jsonResponse(200, DOC_BODY_SAME_HASH); // the re-read
      },
    });
    await store.submit({ ws: "w1", path: "plan.md", decision: "approved", baseVersionId: "v1", expectedContentHash: "sha256:aaa" });
    expect(postCount).toBe(2);
    expect((posts[1] as { baseVersionId: string }).baseVersionId).toBe("v9"); // fresh base from the re-read
    expect(store.getState().status).toBe("succeeded");
  });

  it("AC9: on 412 with CHANGED content hash, records NOTHING and reports content-changed", async () => {
    let postCount = 0;
    const store = createApprovalOpStore({
      request: async (path, init) => {
        if (init?.method === "POST") {
          postCount += 1;
          return jsonResponse(412, ENVELOPE_412);
        }
        return jsonResponse(200, DOC_BODY_NEW_HASH);
      },
    });
    await store.submit({ ws: "w1", path: "plan.md", decision: "approved", baseVersionId: "v1", expectedContentHash: "sha256:aaa" });
    expect(postCount).toBe(1); // no retry
    expect(store.getState().status).toBe("content-changed");
  });

  it("retries at most once: an APPROVAL's second 412 is content-changed, not a transport failure", async () => {
    // The retry carried the base the re-read had just produced, so a second 412
    // means the document moved AGAIN while that retry was in flight. Calling it
    // a transport failure was wrong twice over: the banner would offer Retry,
    // whose frozen snapshot earns the same refusal, and it would name
    // connectivity for a document that is simply churning. The reviewer's
    // position is identical to a changed hash — what they read is no longer
    // what they would be signing — so it gets the same "review again" signal.
    let postCount = 0;
    const store = createApprovalOpStore({
      request: async (path, init) => {
        if (init?.method === "POST") {
          postCount += 1;
          return jsonResponse(412, ENVELOPE_412);
        }
        return jsonResponse(200, DOC_BODY_SAME_HASH);
      },
    });
    await store.submit({ ws: "w1", path: "plan.md", decision: "approved", baseVersionId: "v1", expectedContentHash: "sha256:aaa" });
    expect(postCount).toBe(2); // no loop
    expect(store.getState().status).toBe("content-changed");
  });

  it("a CHANGES-REQUEST's second 412 stays a retryable failure — the typed note keeps a send path", async () => {
    // The twin of the test above, and it must NOT agree with it.
    //
    // `content-changed` is a refusal that offers no Retry (the mobile banner
    // withholds it, pending-action-store's retry gate refuses it) — which is
    // right for an approval, whose whole content is a claim about bytes that
    // are moving. A changes-request makes no such claim: it REJECTS the bytes,
    // and it carries the reviewer's typed note. Remapping it to content-changed
    // stranded that note with no way of ever reaching the requester, which is a
    // worse outcome than a resend against a fresh base.
    let postCount = 0;
    const store = createApprovalOpStore({
      request: async (path, init) => {
        if (init?.method === "POST") {
          postCount += 1;
          return jsonResponse(412, FULL_ENVELOPE_412);
        }
        return jsonResponse(200, DOC_BODY_SAME_HASH);
      },
    });
    await store.submit({
      ws: "w1",
      path: "plan.md",
      decision: "changes_requested",
      note: "The rollback owner is still unnamed.",
      baseVersionId: "v1",
      expectedContentHash: "sha256:aaa",
    });
    expect(postCount).toBe(2); // same single retry — only the classification differs
    const s = store.getState();
    expect(s.status).toBe("failed");
    // And it wears the 412's OWN envelope rather than a fabricated
    // `unreachable`: the failure banner renders that message verbatim, so
    // naming connectivity here would describe a churning document as a network
    // problem.
    if (s.status === "failed") {
      expect(s.failure.kind).toBe("envelope");
      if (s.failure.kind === "envelope") {
        expect(s.failure.envelope.code).toBe("precondition_failed");
        expect(s.failure.envelope.message).toBe("This document changed since you opened it.");
      }
    }
  });

  it("falls back to malformed-response when that second 412 carries no usable envelope", async () => {
    // A 412 is detected by its STATUS, so the store reaches this arm even when
    // the body fails the strict envelope check. There is then nothing honest to
    // quote — but the failure must still be a retryable one, because the note's
    // send path is what this whole arm exists to protect.
    const store = createApprovalOpStore({
      request: async (path, init) =>
        init?.method === "POST"
          ? jsonResponse(412, ENVELOPE_412) // partial: fails isErrorEnvelope
          : jsonResponse(200, DOC_BODY_SAME_HASH),
    });
    await store.submit({
      ws: "w1",
      path: "plan.md",
      decision: "changes_requested",
      note: "Still no rollback owner.",
      baseVersionId: "v1",
      expectedContentHash: "sha256:aaa",
    });
    const s = store.getState();
    expect(s.status).toBe("failed");
    if (s.status === "failed") expect(s.failure.kind).toBe("malformed-response");
  });

  it("a changes-request still refuses on a CHANGED hash — the split is only about the SECOND 412", async () => {
    // The decision fork lives in the second-stale arm alone. A first 412 whose
    // re-read shows the prose actually moved is a refusal for both decisions:
    // there, the document is known to have changed under the reviewer.
    let postCount = 0;
    const store = createApprovalOpStore({
      request: async (path, init) => {
        if (init?.method === "POST") {
          postCount += 1;
          return jsonResponse(412, ENVELOPE_412);
        }
        return jsonResponse(200, DOC_BODY_NEW_HASH);
      },
    });
    await store.submit({
      ws: "w1",
      path: "plan.md",
      decision: "changes_requested",
      note: "Needs a rollback owner.",
      baseVersionId: "v1",
      expectedContentHash: "sha256:aaa",
    });
    expect(postCount).toBe(1); // no retry
    expect(store.getState().status).toBe("content-changed");
  });

  it("412 followed by a re-read transport throw refuses rather than retrying blind, classified unreachable", async () => {
    let postCount = 0;
    const store = createApprovalOpStore({
      request: async (path, init) => {
        if (init?.method === "POST") {
          postCount += 1;
          return jsonResponse(412, ENVELOPE_412);
        }
        throw new Error("network down"); // the re-read fails at the transport level
      },
    });
    await store.submit({ ws: "w1", path: "plan.md", decision: "approved", baseVersionId: "v1", expectedContentHash: "sha256:aaa" });
    expect(postCount).toBe(1); // no retry without a verified fresh hash
    const s = store.getState();
    expect(s.status).toBe("failed");
    if (s.status === "failed") expect(s.failure.kind).toBe("unreachable");
  });

  it("412 followed by a re-read that 500s with a valid error envelope surfaces that envelope, not unreachable", async () => {
    let postCount = 0;
    const store = createApprovalOpStore({
      request: async (path, init) => {
        if (init?.method === "POST") {
          postCount += 1;
          return jsonResponse(412, ENVELOPE_412);
        }
        // A full, valid error envelope (unlike ENVELOPE_412's minimal shape) —
        // isErrorEnvelope should recognize it and the store must preserve
        // that classification rather than collapsing it to "unreachable".
        return jsonResponse(500, {
          code: "server_error",
          action: "retry_transient",
          message: "boom",
          retryable: true,
        });
      },
    });
    await store.submit({ ws: "w1", path: "plan.md", decision: "approved", baseVersionId: "v1", expectedContentHash: "sha256:aaa" });
    expect(postCount).toBe(1); // no retry
    const s = store.getState();
    expect(s.status).toBe("failed");
    if (s.status === "failed") {
      expect(s.failure.kind).toBe("envelope");
      if (s.failure.kind === "envelope") expect(s.failure.envelope.code).toBe("server_error");
    }
  });

  it("412 followed by a re-read non-2xx with a non-envelope body is malformed-response, not unreachable", async () => {
    let postCount = 0;
    const store = createApprovalOpStore({
      request: async (path, init) => {
        if (init?.method === "POST") {
          postCount += 1;
          return jsonResponse(412, ENVELOPE_412);
        }
        return jsonResponse(500, { error: "oops" }); // non-2xx, body doesn't satisfy isErrorEnvelope
      },
    });
    await store.submit({ ws: "w1", path: "plan.md", decision: "approved", baseVersionId: "v1", expectedContentHash: "sha256:aaa" });
    expect(postCount).toBe(1); // no retry
    const s = store.getState();
    expect(s.status).toBe("failed");
    if (s.status === "failed") expect(s.failure.kind).toBe("malformed-response");
  });

  it("412 followed by a re-read 2xx with a contract-invalid body is malformed-response, not unreachable", async () => {
    let postCount = 0;
    const store = createApprovalOpStore({
      request: async (path, init) => {
        if (init?.method === "POST") {
          postCount += 1;
          return jsonResponse(412, ENVELOPE_412);
        }
        return jsonResponse(200, { nonsense: true }); // 2xx but fails parseDocReadBody
      },
    });
    await store.submit({ ws: "w1", path: "plan.md", decision: "approved", baseVersionId: "v1", expectedContentHash: "sha256:aaa" });
    expect(postCount).toBe(1); // no retry
    const s = store.getState();
    expect(s.status).toBe("failed");
    if (s.status === "failed") expect(s.failure.kind).toBe("malformed-response");
  });

  it("non-412 envelope errors go straight to failed", async () => {
    const store = createApprovalOpStore({
      request: async () => jsonResponse(404, { code: "not_found", message: "gone" }),
    });
    await store.submit({ ws: "w1", path: "plan.md", decision: "changes_requested", baseVersionId: "v1", expectedContentHash: "sha256:aaa" });
    expect(store.getState().status).toBe("failed");
  });

  it("transport throw goes to failed(unreachable)", async () => {
    const store = createApprovalOpStore({
      request: async () => { throw new Error("boom"); },
    });
    await store.submit({ ws: "w1", path: "plan.md", decision: "approved", baseVersionId: "v1", expectedContentHash: "sha256:aaa" });
    const s = store.getState();
    expect(s.status).toBe("failed");
    if (s.status === "failed") expect(s.failure.kind).toBe("unreachable");
  });

  it("note rides the POST body when supplied", async () => {
    let sent: unknown;
    const store = createApprovalOpStore({
      request: async (path, init) => {
        sent = JSON.parse(init!.body as string);
        return jsonResponse(200, OK_BODY);
      },
    });
    await store.submit({ ws: "w1", path: "plan.md", decision: "approved", note: "LGTM", baseVersionId: "v1", expectedContentHash: "sha256:aaa" });
    expect(sent).toEqual({ decision: "approved", note: "LGTM", baseVersionId: "v1" });
  });

  it("final-review Minor #6: a 200 body missing versionId is malformed-response, not a silent success", async () => {
    const store = createApprovalOpStore({
      request: async () => jsonResponse(200, { approvals: [], contentHash: "sha256:aaa" }), // no versionId
    });
    await store.submit({ ws: "w1", path: "plan.md", decision: "approved", baseVersionId: "v1", expectedContentHash: "sha256:aaa" });
    const s = store.getState();
    expect(s.status).toBe("failed");
    if (s.status === "failed") expect(s.failure.kind).toBe("malformed-response");
  });

  it("final-review Minor #6: a 200 body with a mistyped versionId (non-string) is malformed-response", async () => {
    const store = createApprovalOpStore({
      request: async () => jsonResponse(200, { versionId: 12345, approvals: [], contentHash: "sha256:aaa" }),
    });
    await store.submit({ ws: "w1", path: "plan.md", decision: "approved", baseVersionId: "v1", expectedContentHash: "sha256:aaa" });
    const s = store.getState();
    expect(s.status).toBe("failed");
    if (s.status === "failed") expect(s.failure.kind).toBe("malformed-response");
  });

  it("final-review Minor #6: contentHash stays lenient — a 200 body missing contentHash still succeeds with \"\"", async () => {
    const store = createApprovalOpStore({
      request: async () => jsonResponse(200, { versionId: "v2", approvals: [] }), // no contentHash
    });
    await store.submit({ ws: "w1", path: "plan.md", decision: "approved", baseVersionId: "v1", expectedContentHash: "sha256:aaa" });
    const s = store.getState();
    expect(s.status).toBe("succeeded");
    if (s.status === "succeeded") {
      expect(s.versionId).toBe("v2");
      expect(s.contentHash).toBe("");
    }
  });

  it("reset returns to idle and drops a late response", async () => {
    let release: (r: Response) => void = () => {};
    const gate = new Promise<Response>((res) => { release = res; });
    const store = createApprovalOpStore({ request: async () => gate });
    const p = store.submit({ ws: "w1", path: "plan.md", decision: "approved", baseVersionId: "v1", expectedContentHash: "sha256:aaa" });
    store.reset();
    release(jsonResponse(200, OK_BODY));
    await p;
    expect(store.getState().status).toBe("idle"); // late response dropped
  });
});

// #1582: the host's 412 now names who moved the document. A changes-request's
// second 412 carries the envelope whole, and the failure sentence quotes the
// host's own words — so the mover reaches the reviewer with no client copy.
describe("stale refusal naming the mover (#1582)", () => {
  const RICH_412 = {
    code: "precondition_failed",
    action: "repull_reapply",
    retryable: false,
    message: "Maya Chen changed this document since you loaded it.",
    staleReason: "document_moved",
    currentVersionId: "v9",
    movedBy: { name: "Maya Chen", kind: "human", versionId: "v8", at: "2026-11-20T15:00:00.000Z" },
  };

  it("keeps the second 412's envelope verbatim, new fields included", async () => {
    const store = createApprovalOpStore({
      request: async (_path, init) =>
        init?.method === "POST" ? jsonResponse(412, RICH_412) : jsonResponse(200, DOC_BODY_SAME_HASH),
    });
    await store.submit({
      ws: "w1",
      path: "plan.md",
      decision: "changes_requested",
      note: "Name the rollback owner.",
      baseVersionId: "v1",
      expectedContentHash: "sha256:aaa",
    });
    const s = store.getState();
    if (s.status !== "failed" || s.failure.kind !== "envelope") throw new Error("expected an envelope failure");
    expect(s.failure.envelope).toEqual(RICH_412);
    expect(approvalFailureMessage(s.failure, "decision")).toBe(
      "Couldn't record your decision. Maya Chen changed this document since you loaded it. Try again."
    );
  });
});
