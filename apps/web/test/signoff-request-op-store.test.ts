import { describe, expect, it } from "vitest";
import { classifyError, type PrincipalRef, type SyncErrorCode } from "@draftmesh/contracts";
import {
  createSignoffRequestOpStore,
  signoffRequestStateForDoc,
} from "../src/workspaces/signoff-request-op-store";
import { markerOpPath, markerPatchPath } from "../src/workspaces/marker-op-store";

const WS = "ws-1";
const PATH = "spec.md";

const DANA: PrincipalRef = { name: "Dana", principalId: "p-dana" };
const PRIYA: PrincipalRef = { name: "Priya", principalId: "p-priya" };
const SAM: PrincipalRef = { name: "Sam" };

function markerBody(versionId: string): string {
  return JSON.stringify({
    versionId,
    marker: {
      id: `c-${versionId}`,
      type: "approval_request",
      author: "Me",
      status: "open",
      replies: [],
      payload: { contentHash: "sha256:x" },
      spliceByteOffset: 0,
    },
  });
}

function okResponse(versionId: string): Response {
  return new Response(markerBody(versionId), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function errorResponse(status: number, code: SyncErrorCode): Response {
  // A real envelope, built through the shared policy — isErrorEnvelope rejects
  // a hand-invented `action`, and the store would then report the honest 412
  // as malformed-response.
  const policy = classifyError(code);
  return new Response(
    JSON.stringify({ code, action: policy.action, message: "moved on", retryable: policy.retryable }),
    { status, headers: { "content-type": "application/json" } }
  );
}

interface Call {
  url: string;
  method?: string;
  body: Record<string, unknown>;
}

/** A request stub that answers from a scripted queue and records each call. */
function scripted(responses: (() => Response | Promise<Response>)[]): {
  request: (url: string, init?: RequestInit) => Promise<Response>;
  calls: Call[];
} {
  const calls: Call[] = [];
  let i = 0;
  return {
    calls,
    request: async (url, init) => {
      calls.push({
        url,
        ...(init?.method !== undefined ? { method: init.method } : {}),
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      const next = responses[i++];
      if (next === undefined) throw new Error(`unscripted request #${i}: ${url}`);
      return next();
    },
  };
}

describe("signoff-request-op-store", () => {
  it("CAS-chains: one POST per requestee, in order, each based on the previous versionId", async () => {
    const { request, calls } = scripted([
      () => okResponse("v-2"),
      () => okResponse("v-3"),
      () => okResponse("v-4"),
    ]);
    const store = createSignoffRequestOpStore({ request });

    await store.submit({
      ws: WS,
      path: PATH,
      baseVersionId: "v-1",
      requestees: [DANA, PRIYA, SAM],
      note: "Ready for §3.",
    });

    expect(calls).toHaveLength(3);
    for (const c of calls) {
      expect(c.url).toBe(markerOpPath(WS, PATH));
      expect(c.body["type"]).toBe("approval_request");
      // Doc-level: never a quote, so the request can't read as being about a
      // passage.
      expect(c.body["anchor"]).toEqual({ quote: "", spliceByteOffset: 0 });
      expect(c.body["payload"]).toEqual({ note: "Ready for §3." });
    }
    // The chain, and the assignee order it followed.
    expect(calls.map((c) => c.body["baseVersionId"])).toEqual(["v-1", "v-2", "v-3"]);
    expect(calls.map((c) => c.body["assignedTo"])).toEqual([DANA, PRIYA, SAM]);
    // Phase 4: no requirement chosen, so no `requires` key on any body.
    for (const c of calls) expect("requires" in c.body).toBe(false);

    const state = store.getState();
    expect(state.status).toBe("succeeded");
    // The last write's versionId — the caller's new base.
    expect(state).toMatchObject({ versionId: "v-4" });
  });

  // Phase 4: "Who decides" rides at the top level of every requestee's body,
  // and only when set.
  it("sends requires on every request when set", async () => {
    const { request, calls } = scripted([() => okResponse("v-2"), () => okResponse("v-3")]);
    const store = createSignoffRequestOpStore({ request });
    await store.submit({
      ws: WS,
      path: PATH,
      baseVersionId: "v-1",
      requestees: [DANA, PRIYA],
      requires: "human",
    });
    expect(calls.map((c) => c.body["requires"])).toEqual(["human", "human"]);
    expect(calls.map((c) => c.body["payload"])).toEqual([{}, {}]);
  });

  // Issue #469: one ask, one deadline — the due day rides on every requestee's
  // marker, beside the note.
  it("sends the optional dueDate on every requestee's payload", async () => {
    const { request, calls } = scripted([() => okResponse("v-2"), () => okResponse("v-3")]);
    const store = createSignoffRequestOpStore({ request });
    await store.submit({
      ws: WS,
      path: PATH,
      baseVersionId: "v-1",
      requestees: [DANA, PRIYA],
      note: "By Thursday.",
      dueDate: "2026-10-01",
    });
    expect(calls.map((c) => c.body["payload"])).toEqual([
      { note: "By Thursday.", dueDate: "2026-10-01" },
      { note: "By Thursday.", dueDate: "2026-10-01" },
    ]);
  });

  it("surfaces a mid-chain failure as `partial`, never as success, and stops", async () => {
    const { request, calls } = scripted([
      () => okResponse("v-2"),
      () => errorResponse(412, "precondition_failed"),
    ]);
    const store = createSignoffRequestOpStore({ request });

    await store.submit({
      ws: WS,
      path: PATH,
      baseVersionId: "v-1",
      requestees: [DANA, PRIYA, SAM],
    });

    // Sam is never attempted: the held base is known-stale after the 412, so
    // a third POST would fail for a reason that says nothing about Sam.
    expect(calls).toHaveLength(2);
    const state = store.getState();
    expect(state.status).toBe("partial");
    expect(state).toMatchObject({
      succeeded: [DANA],
      // The unattempted requestee is reported alongside the one that failed.
      failed: [PRIYA, SAM],
      // Deviation from the state list, deliberate: a partial run MOVED HEAD,
      // so it must carry the versionId that drives the adopt-refresh.
      versionId: "v-2",
    });
    expect(state).toMatchObject({ failure: { kind: "envelope" } });
  });

  it("reports `failed` (not partial) when the very first request fails", async () => {
    const { request } = scripted([() => errorResponse(409, "anchor_not_found")]);
    const store = createSignoffRequestOpStore({ request });

    await store.submit({ ws: WS, path: PATH, baseVersionId: "v-1", requestees: [DANA, PRIYA] });

    const state = store.getState();
    expect(state.status).toBe("failed");
    expect(state).toMatchObject({ failed: [DANA, PRIYA] });
  });

  it("treats a 200 with an unreadable body as a failure, not a silent success", async () => {
    const { request } = scripted([
      () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }),
    ]);
    const store = createSignoffRequestOpStore({ request });

    await store.submit({ ws: WS, path: PATH, baseVersionId: "v-1", requestees: [DANA] });

    expect(store.getState()).toMatchObject({
      status: "failed",
      failure: { kind: "malformed-response" },
    });
  });

  it("drops a late response from a run issued before reset() (doc switch)", async () => {
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { request } = scripted([
      async () => {
        await gate;
        return okResponse("v-2");
      },
    ]);
    const store = createSignoffRequestOpStore({ request });

    const inflight = store.submit({
      ws: WS,
      path: PATH,
      baseVersionId: "v-1",
      requestees: [DANA],
    });
    expect(store.getState().status).toBe("posting");

    store.reset();
    expect(store.getState().status).toBe("idle");

    release!();
    await inflight;

    // The doc that was open when this landed is not the doc it was issued
    // against — the run's outcome never reaches the new document's header.
    expect(store.getState().status).toBe("idle");
  });

  it("writes nothing when there is nobody to ask", async () => {
    const { request, calls } = scripted([]);
    const store = createSignoffRequestOpStore({ request });

    await store.submit({ ws: WS, path: PATH, baseVersionId: "v-1", requestees: [] });

    expect(calls).toEqual([]);
    expect(store.getState().status).toBe("idle");
  });

  it("signoffRequestStateForDoc hides an outcome belonging to another document", async () => {
    const { request } = scripted([() => okResponse("v-2"), () => errorResponse(412, "precondition_failed")]);
    const store = createSignoffRequestOpStore({ request });
    await store.submit({ ws: WS, path: PATH, baseVersionId: "v-1", requestees: [DANA, PRIYA] });

    const state = store.getState();
    expect(signoffRequestStateForDoc(state, { ws: WS, path: PATH })).toBe(state);
    // A partial banner re-seeds the picker for a retry, so one shown over
    // another document would re-post its requestees into that document.
    expect(signoffRequestStateForDoc(state, { ws: WS, path: "other.md" }).status).toBe("idle");
    expect(signoffRequestStateForDoc(state, null).status).toBe("idle");
  });

  // Issue #471 D5: a card's one-click re-send. The engine refuses an
  // `assignedTo` PATCH on an approval_request, so the re-send is a NEW ask
  // (delivered by the sign-off email tap) followed by the cancel of the
  // name-only one it replaces — in that order, CAS-chained.
  describe("re-send (supersedes)", () => {
    const RAJ: PrincipalRef = { name: "Raj Mehta", principalId: "user_01RAJ", principalKind: "user" };

    it("POSTs the new ask first, then cancels the old one on the new base", async () => {
      const { request, calls } = scripted([() => okResponse("v-2"), () => okResponse("v-3")]);
      const store = createSignoffRequestOpStore({ request });
      await store.submit({
        ws: WS,
        path: PATH,
        baseVersionId: "v-1",
        requestees: [RAJ],
        note: "Check §3.",
        dueDate: "2026-10-01",
        supersedes: "r-name",
      });
      expect(calls).toHaveLength(2);
      expect(calls[0]!.url).toBe(markerOpPath(WS, PATH));
      expect(calls[0]!.method).toBe("POST");
      expect(calls[0]!.body["assignedTo"]).toEqual(RAJ);
      expect(calls[0]!.body["baseVersionId"]).toBe("v-1");
      expect(calls[0]!.body["payload"]).toEqual({ note: "Check §3.", dueDate: "2026-10-01" });
      expect(calls[1]!.url).toBe(markerPatchPath(WS, PATH, "r-name"));
      expect(calls[1]!.method).toBe("PATCH");
      // A status flip on the chain's new base — and nothing else: no
      // assignedTo, which the engine would refuse.
      expect(calls[1]!.body).toEqual({ baseVersionId: "v-2", status: "resolved" });
      expect(store.getState()).toEqual({
        status: "succeeded",
        ws: WS,
        path: PATH,
        versionId: "v-3",
        resend: true,
      });
    });

    it("never cancels the old ask when the new one failed", async () => {
      const { request, calls } = scripted([() => errorResponse(412, "precondition_failed")]);
      const store = createSignoffRequestOpStore({ request });
      await store.submit({
        ws: WS,
        path: PATH,
        baseVersionId: "v-1",
        requestees: [RAJ],
        supersedes: "r-name",
      });
      expect(calls).toHaveLength(1);
      const state = store.getState();
      expect(state.status).toBe("failed");
      expect(state.status === "failed" && state.resend).toBe(true);
    });

    it("a refused cancel is NOT a full success: the new ask stands, the old one is reported open", async () => {
      const { request, calls } = scripted([
        () => okResponse("v-2"),
        () => errorResponse(403, "forbidden"),
      ]);
      const store = createSignoffRequestOpStore({ request });
      await store.submit({
        ws: WS,
        path: PATH,
        baseVersionId: "v-1",
        requestees: [RAJ],
        supersedes: "r-name",
      });
      // A refusal is not staleness: no re-read, no retry.
      expect(calls).toHaveLength(2);
      expect(store.getState()).toEqual({
        status: "succeeded",
        ws: WS,
        path: PATH,
        versionId: "v-2",
        resend: true,
        cancelFailed: true,
        sentTo: "Raj Mehta",
      });
    });

    it("a 409 on the cancel re-reads the head once and retries on it", async () => {
      const { request, calls } = scripted([
        () => okResponse("v-2"),
        () => errorResponse(409, "anchor_not_found"),
        () =>
          new Response(JSON.stringify({ path: PATH, content: "x", versionId: "v-5" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        () => okResponse("v-6"),
      ]);
      const store = createSignoffRequestOpStore({ request });
      await store.submit({
        ws: WS,
        path: PATH,
        baseVersionId: "v-1",
        requestees: [RAJ],
        supersedes: "r-name",
      });
      expect(calls).toHaveLength(4);
      expect(calls[2]!.method).toBeUndefined(); // the GET re-read
      expect(calls[3]!.url).toBe(markerPatchPath(WS, PATH, "r-name"));
      expect(calls[3]!.body).toEqual({ baseVersionId: "v-5", status: "resolved" });
      expect(store.getState()).toEqual({
        status: "succeeded",
        ws: WS,
        path: PATH,
        versionId: "v-6",
        resend: true,
      });
    });

    it("only ONE retry: a second 409 reports the old request still open", async () => {
      const { request, calls } = scripted([
        () => okResponse("v-2"),
        () => errorResponse(409, "anchor_not_found"),
        () =>
          new Response(JSON.stringify({ versionId: "v-5" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        () => errorResponse(409, "anchor_not_found"),
      ]);
      const store = createSignoffRequestOpStore({ request });
      await store.submit({
        ws: WS,
        path: PATH,
        baseVersionId: "v-1",
        requestees: [RAJ],
        supersedes: "r-name",
      });
      expect(calls).toHaveLength(4);
      const state = store.getState();
      expect(state.status === "succeeded" && state.cancelFailed).toBe(true);
    });

    it("a reset after the POST landed still cancels the old ask — only the report is dropped", async () => {
      let releasePost: (() => void) | undefined;
      const { request, calls } = scripted([
        () =>
          new Promise<Response>((resolve) => {
            releasePost = () => resolve(okResponse("v-2"));
          }),
        () => okResponse("v-3"),
      ]);
      const store = createSignoffRequestOpStore({ request });
      const run = store.submit({
        ws: WS,
        path: PATH,
        baseVersionId: "v-1",
        requestees: [RAJ],
        supersedes: "r-name",
      });
      await Promise.resolve();
      store.reset();
      releasePost!();
      await run;
      expect(calls).toHaveLength(2);
      expect(calls[1]!.url).toBe(markerPatchPath(WS, PATH, "r-name"));
      expect(calls[1]!.body).toEqual({ baseVersionId: "v-2", status: "resolved" });
      expect(store.getState()).toEqual({ status: "idle" });
    });

    it("an ordinary ask carries no resend tag and makes no PATCH", async () => {
      const { request, calls } = scripted([() => okResponse("v-2")]);
      const store = createSignoffRequestOpStore({ request });
      await store.submit({ ws: WS, path: PATH, baseVersionId: "v-1", requestees: [RAJ] });
      expect(calls).toHaveLength(1);
      expect(store.getState()).toEqual({ status: "succeeded", ws: WS, path: PATH, versionId: "v-2" });
    });
  });

  // Issue #944 D4: "Cancel request" on a card — the re-send's close on its
  // own. Nobody is asked, so there is no POST; the states carry `cancels`.
  describe("bare cancel", () => {
    it("PATCHes {baseVersionId, status:'resolved'} on the request, and nothing else", async () => {
      const { request, calls } = scripted([() => okResponse("v-2")]);
      const store = createSignoffRequestOpStore({ request });
      await store.cancel({ ws: WS, path: PATH, baseVersionId: "v-1", markerId: "r-dead" });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.url).toBe(markerPatchPath(WS, PATH, "r-dead"));
      expect(calls[0]!.method).toBe("PATCH");
      expect(calls[0]!.body).toEqual({ baseVersionId: "v-1", status: "resolved" });
      expect(store.getState()).toEqual({
        status: "succeeded",
        ws: WS,
        path: PATH,
        versionId: "v-2",
        cancels: "r-dead",
      });
    });

    it("a 409 re-reads the head once and retries on it", async () => {
      const { request, calls } = scripted([
        () => errorResponse(409, "anchor_not_found"),
        () =>
          new Response(JSON.stringify({ versionId: "v-5" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        () => okResponse("v-6"),
      ]);
      const store = createSignoffRequestOpStore({ request });
      await store.cancel({ ws: WS, path: PATH, baseVersionId: "v-1", markerId: "r-dead" });
      expect(calls).toHaveLength(3);
      expect(calls[1]!.method).toBeUndefined(); // the GET re-read
      expect(calls[2]!.body).toEqual({ baseVersionId: "v-5", status: "resolved" });
      expect(store.getState()).toEqual({
        status: "succeeded",
        ws: WS,
        path: PATH,
        versionId: "v-6",
        cancels: "r-dead",
      });
    });

    it("only ONE retry: a second 409 is a failure, the request still open", async () => {
      const { request, calls } = scripted([
        () => errorResponse(409, "anchor_not_found"),
        () =>
          new Response(JSON.stringify({ versionId: "v-5" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        () => errorResponse(409, "anchor_not_found"),
      ]);
      const store = createSignoffRequestOpStore({ request });
      await store.cancel({ ws: WS, path: PATH, baseVersionId: "v-1", markerId: "r-dead" });
      expect(calls).toHaveLength(3);
      const state = store.getState();
      expect(state.status).toBe("failed");
      expect(state.status === "failed" && state.cancels).toBe("r-dead");
    });

    it("a refusal reports its envelope — no re-read, no retry, nobody listed as un-asked", async () => {
      const policy = classifyError("forbidden");
      const { request, calls } = scripted([
        () =>
          new Response(
            JSON.stringify({
              code: "forbidden",
              action: policy.action,
              message: "nope",
              retryable: policy.retryable,
              reason: "not_addressee",
            }),
            { status: 403, headers: { "content-type": "application/json" } }
          ),
      ]);
      const store = createSignoffRequestOpStore({ request });
      await store.cancel({ ws: WS, path: PATH, baseVersionId: "v-1", markerId: "r-dead" });
      expect(calls).toHaveLength(1);
      const state = store.getState();
      expect(state.status).toBe("failed");
      if (state.status !== "failed") return;
      expect(state.cancels).toBe("r-dead");
      expect(state.failed).toEqual([]);
      expect(state.resend).toBeUndefined();
      expect(state.failure.kind).toBe("envelope");
      expect(state.failure.kind === "envelope" && state.failure.envelope.reason).toBe("not_addressee");
    });

    it("an unreachable host is a failure, never a success", async () => {
      const store = createSignoffRequestOpStore({
        request: async () => {
          throw new Error("offline");
        },
      });
      await store.cancel({ ws: WS, path: PATH, baseVersionId: "v-1", markerId: "r-dead" });
      expect(store.getState()).toEqual({
        status: "failed",
        ws: WS,
        path: PATH,
        failed: [],
        failure: { kind: "unreachable" },
        cancels: "r-dead",
      });
    });

    it("a reset mid-flight drops the report, not the write", async () => {
      let release: (() => void) | undefined;
      const { request, calls } = scripted([
        () =>
          new Promise<Response>((resolve) => {
            release = () => resolve(okResponse("v-2"));
          }),
      ]);
      const store = createSignoffRequestOpStore({ request });
      const run = store.cancel({ ws: WS, path: PATH, baseVersionId: "v-1", markerId: "r-dead" });
      await Promise.resolve();
      store.reset();
      release!();
      await run;
      expect(calls).toHaveLength(1);
      expect(store.getState()).toEqual({ status: "idle" });
    });
  });
});
