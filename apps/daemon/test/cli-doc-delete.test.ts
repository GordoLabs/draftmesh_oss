// Issue #1648 (specs/document-delete-design.md §4.6): `draftmesh doc delete`,
// `doc restore` and `ws deleted` — plain HTTP verbs over the hosted /v1
// delete routes, against a fake host that answers with the real envelopes.
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { dispatchHostedCommand } from "../src/cli/hosted-dispatch.js";
import { HELP_TEXT, parseCliCommand } from "../src/cli/command.js";
import { formatVerbHelp } from "../src/cli/verbs.js";
import {
  DOC_DELETE_HELP,
  DOC_RESTORE_HELP,
  WS_DELETED_HELP,
  docDeleteVerb,
  shadowingRoute,
  parseDocDeleteArgs,
  runDocDelete,
} from "../src/cli/doc-delete.js";
import type { DocDeleteSeams } from "../src/cli/doc-delete.js";
import type { HostedTarget } from "../src/cli/hosted-mode.js";
import { CLI_USER_AGENT } from "../src/cli/user-agent.js";
import { docErrorBody } from "../src/routes/respond.js";
import { hostErrorEnvelope } from "../src/host/host.js";
import type { DocError } from "@draftmesh/engine/docs/doc-store";

const PAT = "dm_pat_testtoken123";

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}
type Answer = { status: number; headers?: Record<string, string>; body: Buffer | string };

let server: http.Server | null = null;

async function fakeHost(answer: (req: Seen) => Answer): Promise<{ origin: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const entry: Seen = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks) };
      seen.push(entry);
      const out = answer(entry);
      res.writeHead(out.status, { "Content-Type": "application/json", ...out.headers });
      res.end(out.body);
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

afterEach(async () => {
  const closing = server;
  server = null;
  if (closing !== null) {
    closing.closeAllConnections();
    await new Promise<void>((resolve) => closing.close(() => resolve()));
  }
});

function seams(origin: string, token: string | null = PAT) {
  const logs: string[] = [];
  const warns: string[] = [];
  const target: HostedTarget = { origin, token, source: "env" };
  const s: DocDeleteSeams = {
    target,
    fetch: (url, init) => fetch(url, init),
    agentName: "Test Agent",
    log: (m) => logs.push(m),
    warn: (m) => warns.push(m),
    unauthorizedHint: () => "HINT",
  };
  return { s, logs, warns };
}

const ok = (body: unknown): Answer => ({ status: 200, body: JSON.stringify(body) });
/** A store refusal exactly as the routes send it (`finishOutcome` → `docErrorBody`). */
const refusal = (error: DocError): Answer => {
  const env = docErrorBody(error);
  return { status: env.status, body: JSON.stringify(env.body) };
};
/** The document core's answer to a DELETE or POST …/restore with the switch off. */
const CORE_405: Answer = { status: 405, body: JSON.stringify({ error: "method_not_allowed" }) };
/** The token gate's answer for a route it does not know (the switch is off). */
const GATE_DENY: Answer = (() => {
  const env = hostErrorEnvelope("forbidden", "agent_credential");
  return { status: env.status, body: JSON.stringify({ ...env.body, reason: "api_token_not_permitted" }) };
})();
const calls = (seen: Seen[]): string[] => seen.map((r) => `${r.method} ${r.url}`);

describe("parseDocDeleteArgs", () => {
  it("recognises only doc delete, doc restore and ws deleted, and they stay tool commands", () => {
    expect(docDeleteVerb(["doc", "delete", "a.md", "--ws", "W"])).toBe("delete");
    expect(docDeleteVerb(["doc", "restore", "a.md", "--ws", "W"])).toBe("restore");
    expect(docDeleteVerb(["ws", "deleted", "W"])).toBe("deleted");
    expect(docDeleteVerb(["doc", "read", "delete"])).toBeNull();
    expect(docDeleteVerb(["ws", "delete", "W"])).toBeNull();
    expect(docDeleteVerb(["doc", "deleted"])).toBeNull();
    expect(parseCliCommand(["doc", "delete", "a.md", "--ws", "W"])).toBe("tool");
    expect(parseCliCommand(["ws", "deleted", "W"])).toBe("tool");
  });

  it("reads the path, --ws in both spellings, DRAFTMESH_WS, --base-version-id and --json", () => {
    expect(parseDocDeleteArgs(["doc", "delete", "specs/old.md", "--ws", "W"])).toEqual({
      ok: true,
      value: { verb: "delete", workspaceId: "W", path: "specs/old.md", baseVersionId: null, json: false },
    });
    expect(parseDocDeleteArgs(["doc", "delete", "--ws=W", "--base-version-id=v7", "a.md", "--json"])).toEqual({
      ok: true,
      value: { verb: "delete", workspaceId: "W", path: "a.md", baseVersionId: "v7", json: true },
    });
    expect(parseDocDeleteArgs(["doc", "restore", "a.md"], { DRAFTMESH_WS: "ENVWS" })).toEqual({
      ok: true,
      value: { verb: "restore", workspaceId: "ENVWS", path: "a.md", baseVersionId: null, json: false },
    });
    // A path that is itself named `delete` or `doc` is a path, not the verb.
    expect(parseDocDeleteArgs(["doc", "delete", "delete", "--ws", "W"])).toMatchObject({ ok: true, value: { path: "delete" } });
    expect(parseDocDeleteArgs(["ws", "deleted", "W", "--json"])).toEqual({
      ok: true,
      value: { verb: "deleted", workspaceId: "W", path: "", baseVersionId: null, json: true },
    });
    expect(parseDocDeleteArgs(["ws", "deleted", "--ws", "W"])).toMatchObject({ ok: true, value: { workspaceId: "W" } });
    expect(parseDocDeleteArgs(["ws", "deleted"], { DRAFTMESH_WS: "ENVWS" })).toMatchObject({ ok: true, value: { workspaceId: "ENVWS" } });
  });

  it("refuses a missing path or workspace, a second path, a folder, a stray flag and restore's --base-version-id", () => {
    for (const argv of [
      ["doc", "delete", "--ws", "W"],
      ["doc", "delete", "a.md"],
      ["doc", "delete", "a.md", "b.md", "--ws", "W"],
      ["doc", "delete", "specs/", "--ws", "W"],
      ["doc", "delete", "/a.md", "--ws", "W"],
      ["doc", "delete", "../../OTHER/docs/victim.md", "--ws", "W"],
      ["doc", "delete", "x/../a.md", "--ws", "W"],
      ["doc", "delete", "./a.md", "--ws", "W"],
      ["doc", "delete", "..", "--ws", "W"],
      ["doc", "delete", "x//a.md", "--ws", "W"],
      ["doc", "restore", "../../OTHER/docs/victim.md", "--ws", "W"],
      ["doc", "restore", "x//a.md", "--ws", "W"],
      ["doc", "delete", "a.md", "--ws", ".."],
      ["doc", "restore", "a.md", "--ws", "."],
      ["ws", "deleted", ".."],
      ["doc", "delete", "a.md", "--ws", "W", "--recursive"],
      ["doc", "delete", "a.md", "--ws", "W", "--base-version-id"],
      ["doc", "delete", "a.md", "--ws", "W", "--ws", "X"],
      ["doc", "restore", "a.md", "--ws", "W", "--base-version-id", "v1"],
      ["doc", "restore", "--ws", "W"],
      ["ws", "deleted"],
      ["ws", "deleted", "W", "X"],
      ["ws", "deleted", "W", "--ws", "X"],
      ["ws", "deleted", "W", "--base-version-id", "v1"],
    ]) {
      const parsed = parseDocDeleteArgs(argv);
      expect(parsed.ok, argv.join(" ")).toBe(false);
      if (!parsed.ok) expect(parsed.message, argv.join(" ")).toContain("Usage: draftmesh ");
    }
    const two = parseDocDeleteArgs(["doc", "delete", "a.md", "b.md", "--ws", "W"]);
    expect(two.ok === false && two.message).toContain("One path per call");
    const noWs = parseDocDeleteArgs(["doc", "delete", "a.md"]);
    expect(noWs.ok === false && noWs.message).toContain("--ws <workspace-id>");
  });
});

describe("doc delete", () => {
  it("reads the document, then deletes against the version that read returned, and prints the restore command", async () => {
    const { origin, seen } = await fakeHost((req) =>
      req.method === "GET"
        ? ok({ path: "specs/old.md", encoding: "text", content: "# Old\n", versionId: "v41", contentHash: "sha256:x" })
        : ok({ versionId: "v42", path: "specs/old.md", lastVersionId: "v40" })
    );
    const { s, logs, warns } = seams(origin);
    expect((await runDocDelete(["doc", "delete", "specs/old.md", "--ws", "W"], s)).exitCode).toBe(0);
    expect(warns).toEqual([]);
    expect(calls(seen)).toEqual(["GET /v1/workspaces/W/docs/specs/old.md", "DELETE /v1/workspaces/W/docs/specs/old.md?baseVersionId=v41"]);
    // The base rides the query only: a DELETE carries no body.
    expect(seen[1]!.body.byteLength).toBe(0);
    for (const req of seen) {
      expect(req.headers["authorization"]).toBe(`Bearer ${PAT}`);
      expect(req.headers["user-agent"]).toBe(CLI_USER_AGENT);
    }
    expect(logs).toEqual([
      "Deleted specs/old.md from workspace W.",
      "Version: v42",
      "Last version of the file: v40",
      "Restore it with: draftmesh doc restore specs/old.md --ws W",
    ]);
  });

  it("encodes a workspace id and a path with spaces and non-ASCII one segment at a time", async () => {
    const path = "notes 2026/résumé – 日本語 #1?.md";
    const { origin, seen } = await fakeHost((req) =>
      req.method === "GET" ? ok({ path, encoding: "text", content: "", versionId: "v 1/2" }) : ok({ versionId: "v2", path, lastVersionId: "v1" })
    );
    const { s, logs } = seams(origin);
    expect((await runDocDelete(["doc", "delete", path, "--ws", "W 1"], s)).exitCode).toBe(0);
    const encoded = path.split("/").map(encodeURIComponent).join("/");
    expect(encoded).toBe("notes%202026/r%C3%A9sum%C3%A9%20%E2%80%93%20%E6%97%A5%E6%9C%AC%E8%AA%9E%20%231%3F.md");
    expect(calls(seen)).toEqual([
      `GET /v1/workspaces/W%201/docs/${encoded}`,
      `DELETE /v1/workspaces/W%201/docs/${encoded}?baseVersionId=v+1%2F2`,
    ]);
    expect(new URL(seen[1]!.url, origin).searchParams.get("baseVersionId")).toBe("v 1/2");
    // The restore command is one shell word per argument.
    expect(logs.at(-1)).toBe(`Restore it with: draftmesh doc restore '${path}' --ws 'W 1'`);
  });

  it("--json prints the host's answer with the workspace and the restore command", async () => {
    const { origin } = await fakeHost((req) =>
      req.method === "GET" ? ok({ versionId: "v1" }) : ok({ versionId: "v2", path: "a.md", lastVersionId: "v1" })
    );
    const { s, logs, warns } = seams(origin);
    expect((await runDocDelete(["doc", "delete", "a.md", "--ws", "W", "--json"], s)).exitCode).toBe(0);
    expect(warns).toEqual([]);
    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0]!)).toEqual({
      workspaceId: "W",
      versionId: "v2",
      path: "a.md",
      lastVersionId: "v1",
      restoreCommand: "draftmesh doc restore a.md --ws W",
    });
  });

  it("--base-version-id skips the read", async () => {
    const { origin, seen } = await fakeHost(() => ok({ versionId: "v9", path: "a.md", lastVersionId: "v7" }));
    const { s } = seams(origin);
    expect((await runDocDelete(["doc", "delete", "a.md", "--ws", "W", "--base-version-id", "v7"], s)).exitCode).toBe(0);
    expect(calls(seen)).toEqual(["DELETE /v1/workspaces/W/docs/a.md?baseVersionId=v7"]);
  });

  it("an image: reads it, and deletes against the version that read's header names; names who embeds it", async () => {
    const { origin, seen } = await fakeHost((req) => {
      if (req.method === "DELETE") return ok({ versionId: "v6", path: "img/a b.png", lastVersionId: "v3", referencedBy: ["notes/a.md", "b.md"] });
      return { status: 200, headers: { "Content-Type": "image/png", "X-DraftMesh-Version-Id": "v5" }, body: Buffer.from([0x89, 0x50, 0x4e, 0x47]) };
    });
    const { s, logs, warns } = seams(origin);
    expect((await runDocDelete(["doc", "delete", "img/a b.png", "--ws", "W"], s)).exitCode).toBe(0);
    expect(warns).toEqual([]);
    expect(calls(seen)).toEqual(["GET /v1/workspaces/W/assets/img/a%20b.png", "DELETE /v1/workspaces/W/docs/img/a%20b.png?baseVersionId=v5"]);
    expect(logs.join("\n")).toContain("Still embedded in 2 documents, which now show a missing image:\n  notes/a.md\n  b.md");
  });

  it("an image on a site that names no version: falls back to a document read's version, then reads the image again", async () => {
    const { origin, seen } = await fakeHost((req) => {
      if (req.method === "DELETE") return ok({ versionId: "v6", path: "img/a b.png", lastVersionId: "v3" });
      if (req.url.startsWith("/v1/workspaces/W/docs?")) return ok({ docs: [{ path: "x/history" }, { path: "read me.md" }], nextCursor: "c" });
      if (req.url.includes("/assets/")) return { status: 200, headers: { "Content-Type": "image/png" }, body: Buffer.from([0x89, 0x50, 0x4e, 0x47]) };
      return ok({ path: "read me.md", encoding: "text", content: "x", versionId: "v5" });
    });
    const { s, warns } = seams(origin);
    expect((await runDocDelete(["doc", "delete", "img/a b.png", "--ws", "W"], s)).exitCode).toBe(0);
    expect(warns).toEqual([]);
    expect(calls(seen)).toEqual([
      "GET /v1/workspaces/W/assets/img/a%20b.png",
      "GET /v1/workspaces/W/docs?pageSize=1",
      // The listed `x/history` is not a path a read can address; the next one is.
      "GET /v1/workspaces/W/docs/read%20me.md",
      "GET /v1/workspaces/W/assets/img/a%20b.png",
      "DELETE /v1/workspaces/W/docs/img/a%20b.png?baseVersionId=v5",
    ]);
  });

  it("an image that is not there, or no version from the read and no document to take one from, deletes nothing", async () => {
    const missing = await fakeHost(() => refusal({ code: "not_found" }));
    const first = seams(missing.origin);
    expect((await runDocDelete(["doc", "delete", "gone.png", "--ws", "W"], first.s)).exitCode).toBe(1);
    expect(calls(missing.seen)).toEqual(["GET /v1/workspaces/W/assets/gone.png"]);
    expect(first.warns.join("\n")).toContain("could not read gone.png");
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;

    const empty = await fakeHost((req) =>
      req.url.includes("/assets/") ? { status: 200, headers: { "Content-Type": "image/png" }, body: Buffer.from([1]) } : ok({ docs: [], nextCursor: null })
    );
    const second = seams(empty.origin);
    expect((await runDocDelete(["doc", "delete", "only.png", "--ws", "W"], second.s)).exitCode).toBe(1);
    expect(calls(empty.seen)).toEqual(["GET /v1/workspaces/W/assets/only.png", "GET /v1/workspaces/W/docs?pageSize=1"]);
    expect(second.warns.join("\n")).toContain("Pass --base-version-id <versionId>");
  });

  it("a document that is not there is refused by the read, and nothing is sent to delete", async () => {
    const { origin, seen } = await fakeHost(() => refusal({ code: "not_found" }));
    const { s, logs, warns } = seams(origin);
    expect((await runDocDelete(["doc", "delete", "never.md", "--ws", "W"], s)).exitCode).toBe(1);
    expect(calls(seen)).toEqual(["GET /v1/workspaces/W/docs/never.md"]);
    expect(logs).toEqual([]);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain("draftmesh doc delete: could not read never.md: ");
    expect(warns[0]).toContain(String(docErrorBody({ code: "not_found" }).body["message"]));
    expect(warns[0]).toContain("Nothing was deleted.");
  });

  it("a 412 says the file changed since it was read and to run the command again", async () => {
    const { origin } = await fakeHost((req) =>
      req.method === "GET"
        ? ok({ versionId: "v1" })
        : refusal({ code: "precondition_failed", staleReason: "document_moved", currentVersionId: "v3", movedBy: { name: "Dana Whitfield", kind: "human", versionId: "v3", at: "2026-11-22T10:00:00.000Z" } } as DocError)
    );
    const { s, warns } = seams(origin);
    expect((await runDocDelete(["doc", "delete", "a.md", "--ws", "W"], s)).exitCode).toBe(1);
    expect(warns).toEqual([
      "draftmesh doc delete: a.md was changed by Dana Whitfield after it was read, so it was not deleted. Run the command again.",
    ]);
    // With a base the caller named, the advice is to read again.
    const named = seams(origin);
    expect((await runDocDelete(["doc", "delete", "a.md", "--ws", "W", "--base-version-id", "v1"], named.s)).exitCode).toBe(1);
    expect(named.warns[0]).toContain("since version v1, so it was not deleted. Read it again, or run the command without --base-version-id.");
  });

  it("each refusal keeps the host's message and says what the act needs", async () => {
    const cases: Array<{ error: DocError; expects: string[] }> = [
      { error: { code: "forbidden", reason: "capability_too_low", capability: "view", required: "edit" } as DocError, expects: ["[reason: capability_too_low, required: edit, capability: view]"] },
      { error: { code: "forbidden", reason: "api_token_ceiling" } as DocError, expects: ["[reason: api_token_ceiling]", "draftmesh login --capability edit"] },
      { error: { code: "forbidden", reason: "reviewer_seat_ceiling" } as DocError, expects: ["[reason: reviewer_seat_ceiling]"] },
      {
        error: { code: "forbidden", reason: "workspace_edit_required", detail: "Deleting needs Edit on the whole workspace. You can edit this document only." } as DocError,
        expects: ["(Deleting needs Edit on the whole workspace. You can edit this document only.) [reason: workspace_edit_required]"],
      },
      { error: { code: "base_required" }, expects: [] },
      { error: { code: "bad_request" }, expects: [] },
      { error: { code: "not_found" }, expects: ["it may already be deleted", "draftmesh ws deleted W"] },
    ];
    for (const { error, expects } of cases) {
      const { origin, seen } = await fakeHost((req) => (req.method === "GET" ? ok({ versionId: "v1" }) : refusal(error)));
      const { s, logs, warns } = seams(origin);
      const label = `${error.code}:${String((error as { reason?: string }).reason)}`;
      expect((await runDocDelete(["doc", "delete", "a.md", "--ws", "W"], s)).exitCode, label).toBe(1);
      expect(seen.map((r) => r.method), label).toEqual(["GET", "DELETE"]);
      expect(logs, label).toEqual([]);
      expect(warns, label).toHaveLength(1);
      expect(warns[0], label).toContain(String(docErrorBody(error).body["message"]));
      for (const text of expects) expect(warns[0], label).toContain(text);
      // None of these is the "site does not support it" answer, and none is blamed on an agent.
      expect(warns[0], label).not.toContain("does not support");
      expect(warns[0], label).not.toMatch(/agent/i);
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
  });

  it("a 401 adds what to check, and never prints the token", async () => {
    const { origin } = await fakeHost(() => {
      const env = hostErrorEnvelope("unauthorized", "agent_credential");
      return { status: env.status, body: JSON.stringify(env.body) };
    });
    const { s, warns } = seams(origin);
    expect((await runDocDelete(["doc", "delete", "a.md", "--ws", "W"], s)).exitCode).toBe(1);
    expect(warns[0]).toContain("HINT");
    expect(warns.join("\n")).not.toContain(PAT);
  });

  it("an unreachable site is reported plainly", async () => {
    const { s, warns } = seams("http://127.0.0.1:1");
    expect((await runDocDelete(["doc", "delete", "a.md", "--ws", "W"], s)).exitCode).toBe(1);
    expect(warns[0]).toContain("Could not reach DraftMesh at http://127.0.0.1:1");
  });

  it("a delete whose answer is lost says it may have landed, and never invites a blind retry", async () => {
    const { origin } = await fakeHost(() => ok({ versionId: "v1" }));
    const { s, warns } = seams(origin);
    const real = s.fetch;
    s.fetch = (url, init) => (init?.method === "DELETE" ? Promise.reject(new TypeError("fetch failed", { cause: new Error("socket hang up") })) : real(url, init));
    expect((await runDocDelete(["doc", "delete", "a.md", "--ws", "W"], s)).exitCode).toBe(1);
    expect(warns[0]).toContain("The delete may or may not have landed: check `draftmesh ws deleted W` before running it again.");
  });
});

describe("a bare forbidden is blamed on an agent only when the credential is known to be one", () => {
  const bare = refusal({ code: "forbidden" });
  const hostFor = (identity: Answer) =>
    fakeHost((req) => {
      if (req.url === "/v1/identity") return identity;
      return req.method === "GET" ? ok({ versionId: "v1" }) : bare;
    });
  const run = async (origin: string, argv: string[], token: string | null = PAT) => {
    const { s, warns } = seams(origin, token);
    expect((await runDocDelete(argv, s)).exitCode).toBe(1);
    expect(warns).toHaveLength(1);
    return warns[0]!;
  };

  it("a person (an unbound token, or an identity the site will not show) gets the host's words and nothing about agents", async () => {
    for (const identity of [
      ok({ principalId: "p1", displayName: "Dana", principalKind: "user", apiToken: { name: "cli", capability: "edit", agent: null } }),
      ok({ principalId: "p1", displayName: "Dana", principalKind: "user" }),
      bare,
    ]) {
      const { origin, seen } = await hostFor(identity);
      for (const argv of [["doc", "delete", "a.md", "--ws", "W"], ["doc", "restore", "a.md", "--ws", "W"]]) {
        const text = await run(origin, argv);
        expect(text).toContain(String(docErrorBody({ code: "forbidden" }).body["message"]));
        expect(text).not.toMatch(/agent/i);
      }
      // Identity is read only after the refusal, and only from the existing route.
      expect(calls(seen).filter((c) => c.includes("identity"))).toEqual(["GET /v1/identity", "GET /v1/identity"]);
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
  });

  it("a token bound to a personal agent is told so, by the agent's name", async () => {
    const { origin } = await hostFor(ok({ principalKind: "user", apiToken: { name: "cli", capability: "edit", agent: { id: "a1", name: "Jig — Dana" } } }));
    const text = await run(origin, ["doc", "delete", "a.md", "--ws", "W"]);
    expect(text).toContain("This token is bound to a personal agent (Jig — Dana), and agents cannot delete or restore documents");
  });

  it("a registered agent's credential is known by its prefix, with no identity read", async () => {
    const { origin, seen } = await hostFor(bare);
    const text = await run(origin, ["doc", "restore", "a.md", "--ws", "W"], "dm_agt_testcredential");
    expect(text).toContain("This credential is a registered agent's, and agents cannot delete or restore documents.");
    expect(calls(seen)).toEqual(["POST /v1/workspaces/W/docs/a.md/restore"]);
  });
});

describe("a path the document routes read as another route", () => {
  it("shadowingRoute mirrors the dispatch order", () => {
    for (const path of ["x/history", "x/markers", "x/agents", "x/agent-tasks", "x/approvals", "x/summary", "x/questions", "x/rollback", "a/markers/b.md", "a.md/agent-tasks/t1/cancel"]) {
      expect(shadowingRoute("delete", path), path).not.toBeNull();
    }
    for (const path of ["history", "markers", "x/history.md", "x/restore", "markers/b.md", "a/b/c.md", "x/cancel", "x/reviewers", "x/guest-comment-visibility"]) {
      expect(shadowingRoute("delete", path), path).toBeNull();
    }
    expect(shadowingRoute("restore", "x/markers")).toBe("markers");
    for (const path of ["x/history", "markers", "a/markers/b.md", "x/restore"]) expect(shadowingRoute("restore", path), path).toBeNull();
  });

  it("is refused before any request, and is never reported as a site without delete", async () => {
    const { origin, seen } = await fakeHost(() => GATE_DENY);
    for (const argv of [
      ["doc", "delete", "x/history", "--ws", "W"],
      ["doc", "delete", "notes/markers", "--ws", "W", "--base-version-id", "v1"],
      ["doc", "delete", "a/markers/b.md", "--ws", "W"],
      ["doc", "restore", "notes/markers", "--ws", "W"],
    ]) {
      const { s, logs, warns } = seams(origin);
      expect((await runDocDelete(argv, s)).exitCode, argv.join(" ")).toBe(1);
      expect(logs).toEqual([]);
      expect(warns).toHaveLength(1);
      expect(warns[0]).toContain("through the DraftMesh API");
      expect(warns[0]).toContain("Nothing was sent");
      expect(warns[0]).not.toContain("does not support");
    }
    expect(seen).toEqual([]);
  });
});

describe("a site with document delete switched off (D22)", () => {
  it("a token's delete, restore and list get the gate's refusal, and the CLI says the site does not support it", async () => {
    const { origin } = await fakeHost((req) => (req.method === "GET" && req.url.includes("/docs/") ? ok({ versionId: "v1" }) : GATE_DENY));
    for (const argv of [
      ["doc", "delete", "a.md", "--ws", "W"],
      ["doc", "restore", "a.md", "--ws", "W"],
      ["ws", "deleted", "W"],
    ]) {
      const { s, logs, warns } = seams(origin);
      expect((await runDocDelete(argv, s)).exitCode, argv.join(" ")).toBe(1);
      expect(logs).toEqual([]);
      expect(warns).toHaveLength(1);
      expect(warns[0]).toContain(`the DraftMesh site at ${origin} does not support deleting and restoring documents yet. Nothing was changed.`);
      // What the host actually said rides along.
      expect(warns[0]).toContain("(It answered: ");
    }
  });

  it("a session-shaped caller's delete and restore get the core's 405, read the same way", async () => {
    const { origin } = await fakeHost((req) => (req.method === "GET" ? ok({ versionId: "v1" }) : CORE_405));
    for (const argv of [
      ["doc", "delete", "a.md", "--ws", "W"],
      ["doc", "restore", "a.md", "--ws", "W"],
    ]) {
      const { s, warns } = seams(origin, null);
      expect((await runDocDelete(argv, s)).exitCode).toBe(1);
      expect(warns[0]).toContain("does not support deleting and restoring documents yet");
      expect(warns[0]).toContain("(It answered: HTTP 405 method_not_allowed)");
    }
  });

  it("the list's 404 cannot be told from an unreachable workspace, and the CLI says so instead of guessing", async () => {
    const { origin } = await fakeHost(() => refusal({ code: "not_found" }));
    const { s, warns } = seams(origin, null);
    expect((await runDocDelete(["ws", "deleted", "W"], s)).exitCode).toBe(1);
    expect(warns[0]).toContain(String(docErrorBody({ code: "not_found" }).body["message"]));
    expect(warns[0]).toContain("the answer is the same for each");
  });
});

describe("doc restore", () => {
  it("posts no body to …/restore and prints the new version and what it was restored from", async () => {
    const path = "notes 2026/résumé.md";
    const { origin, seen } = await fakeHost(() => ok({ versionId: "v9", path, restoredFrom: "v4" }));
    const { s, logs, warns } = seams(origin);
    expect((await runDocDelete(["doc", "restore", path, "--ws", "W"], s)).exitCode).toBe(0);
    expect(warns).toEqual([]);
    expect(calls(seen)).toEqual(["POST /v1/workspaces/W/docs/notes%202026/r%C3%A9sum%C3%A9.md/restore"]);
    expect(seen[0]!.body.byteLength).toBe(0);
    expect(seen[0]!.headers["authorization"]).toBe(`Bearer ${PAT}`);
    expect(logs).toEqual([`Restored ${path} in workspace W.`, "Version: v9", "Restored from: v4"]);

    const asJson = seams(origin);
    expect((await runDocDelete(["doc", "restore", path, "--ws", "W", "--json"], asJson.s)).exitCode).toBe(0);
    expect(JSON.parse(asJson.logs[0]!)).toEqual({ workspaceId: "W", versionId: "v9", path, restoredFrom: "v4" });
  });

  it("a document named `restore` is restored at …/restore/restore", async () => {
    const { origin, seen } = await fakeHost(() => ok({ versionId: "v2", path: "restore", restoredFrom: "v1" }));
    const { s } = seams(origin);
    expect((await runDocDelete(["doc", "restore", "restore", "--ws", "W"], s)).exitCode).toBe(0);
    expect(calls(seen)).toEqual(["POST /v1/workspaces/W/docs/restore/restore"]);
  });

  it("refusals: nothing to restore, a live path, a held name, and a caller who may not", async () => {
    const cases: Array<{ error: DocError; expects: string[] }> = [
      { error: { code: "not_found" }, expects: ["There is no deleted file to restore at a.md", "draftmesh ws deleted W"] },
      { error: { code: "already_exists" }, expects: ["A file is live at a.md; nothing was restored."] },
      { error: { code: "path_refused", detail: "A file named A.md already uses this name." }, expects: ["(A file named A.md already uses this name.)"] },
      { error: { code: "forbidden", reason: "capability_too_low", capability: "suggest", required: "edit" } as DocError, expects: ["[reason: capability_too_low, required: edit, capability: suggest]"] },
    ];
    for (const { error, expects } of cases) {
      const { origin } = await fakeHost(() => refusal(error));
      const { s, logs, warns } = seams(origin);
      expect((await runDocDelete(["doc", "restore", "a.md", "--ws", "W"], s)).exitCode, error.code).toBe(1);
      expect(logs).toEqual([]);
      expect(warns).toHaveLength(1);
      expect(warns[0], error.code).toContain(String(docErrorBody(error).body["message"]));
      for (const text of expects) expect(warns[0], error.code).toContain(text);
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
  });
});

describe("ws deleted", () => {
  const row = (path: string, n: number) => ({
    path,
    kind: path.endsWith(".png") ? "image" : "document",
    deletedAt: `2026-11-2${n}T22:14:03.000Z`,
    deletedBy: { name: "Dana Whitfield", principalKind: "user" },
    deleteVersionId: `d${n}`,
    lastVersionId: `l${n}`,
    bytes: 100 + n,
  });

  it("follows nextCursor to the end and lists newest first, with the restore command", async () => {
    const { origin, seen } = await fakeHost((req) => {
      const cursor = new URL(req.url, "http://x").searchParams.get("cursor");
      return cursor === null
        ? ok({ items: [row("specs/old one.md", 2)], nextCursor: "c 2" })
        : ok({ items: [row("img/é.png", 1)], nextCursor: null });
    });
    const { s, logs, warns } = seams(origin);
    expect((await runDocDelete(["ws", "deleted", "W 1"], s)).exitCode).toBe(0);
    expect(warns).toEqual([]);
    expect(calls(seen)).toEqual(["GET /v1/workspaces/W%201/deleted?pageSize=200", "GET /v1/workspaces/W%201/deleted?pageSize=200&cursor=c+2"]);
    expect(logs).toEqual([
      "2 deleted files in workspace W 1, newest first:",
      "  specs/old one.md  (document, deleted 2026-11-22T22:14:03.000Z, by Dana Whitfield, 102 bytes)",
      "  img/é.png  (image, deleted 2026-11-21T22:14:03.000Z, by Dana Whitfield, 101 bytes)",
      "Restore one with: draftmesh doc restore <path> --ws 'W 1'",
    ]);
  });

  it("--json prints every page's rows as the host sent them, and the history window when the list was cut", async () => {
    const { origin } = await fakeHost(() => ok({ items: [row("a.md", 1)], nextCursor: null, historyWindowStart: "2026-10-22T00:00:00.000Z" }));
    const { s, logs } = seams(origin);
    expect((await runDocDelete(["ws", "deleted", "--ws", "W", "--json"], s)).exitCode).toBe(0);
    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0]!)).toEqual({ workspaceId: "W", items: [row("a.md", 1)], historyWindowStart: "2026-10-22T00:00:00.000Z" });

    const plain = seams(origin);
    expect((await runDocDelete(["ws", "deleted", "W"], plain.s)).exitCode).toBe(0);
    expect(plain.logs.at(-1)).toBe("Files deleted before 2026-10-22T00:00:00.000Z are outside this plan's history window and are not listed.");
  });

  it("an empty list says so; a caller below Edit is told what the list needs", async () => {
    const none = await fakeHost(() => ok({ items: [], nextCursor: null }));
    const first = seams(none.origin);
    expect((await runDocDelete(["ws", "deleted", "W"], first.s)).exitCode).toBe(0);
    expect(first.logs).toEqual(["No deleted files in workspace W."]);
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;

    const error = { code: "forbidden", reason: "capability_too_low", capability: "view", required: "edit" } as DocError;
    const refused = await fakeHost(() => refusal(error));
    const second = seams(refused.origin);
    expect((await runDocDelete(["ws", "deleted", "W"], second.s)).exitCode).toBe(1);
    expect(second.warns[0]).toContain(String(docErrorBody(error).body["message"]));
    expect(second.warns[0]).toContain("[reason: capability_too_low, required: edit, capability: view]");
  });

  it("a control character in a path or a name never reaches the terminal line", async () => {
    const { origin } = await fakeHost(() =>
      ok({ items: [{ ...row("a\u001b[2Jb.md", 1), deletedBy: { name: "Da\nna" } }], nextCursor: null })
    );
    const { s, logs } = seams(origin);
    expect((await runDocDelete(["ws", "deleted", "W"], s)).exitCode).toBe(0);
    expect(logs[1]).toContain("a?[2Jb.md");
    expect(logs[1]).toContain("by Da?na");
    expect(logs.join("")).not.toMatch(/[\u001b\n]/);
  });
});

describe("dispatch and help", () => {
  let error: MockInstance<typeof console.error>;
  let log: MockInstance<typeof console.log>;
  const savedExitCode = process.exitCode;
  beforeEach(() => {
    vi.stubEnv("DRAFTMESH_AGENT_NAME", "");
    vi.stubEnv("DRAFTMESH_WS", "");
    vi.stubEnv("HTTPS_PROXY", "");
    vi.stubEnv("HTTP_PROXY", "");
    vi.stubEnv("https_proxy", "");
    vi.stubEnv("http_proxy", "");
    error = vi.spyOn(console, "error").mockImplementation(() => {});
    log = vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    error.mockRestore();
    log.mockRestore();
    vi.unstubAllEnvs();
    process.exitCode = savedExitCode;
  });

  it("dispatches doc delete, doc restore and ws deleted over plain HTTP, not the tool runner", async () => {
    const { origin, seen } = await fakeHost((req) => {
      if (req.method === "DELETE") return ok({ versionId: "v2", path: "a.md", lastVersionId: "v1" });
      if (req.method === "POST") return ok({ versionId: "v3", path: "a.md", restoredFrom: "v1" });
      return req.url.endsWith("/deleted?pageSize=200") ? ok({ items: [], nextCursor: null }) : ok({ versionId: "v1" });
    });
    const target: HostedTarget = { origin, token: PAT, source: "env" };
    process.exitCode = undefined;
    await dispatchHostedCommand({ kind: "hosted", argv: ["doc", "delete", "a.md", "--ws", "W"], target }, "tool");
    expect(process.exitCode).toBe(0);
    await dispatchHostedCommand({ kind: "hosted", argv: ["doc", "restore", "a.md", "--ws", "W"], target }, "tool");
    expect(process.exitCode).toBe(0);
    await dispatchHostedCommand({ kind: "hosted", argv: ["ws", "deleted", "W"], target }, "tool");
    expect(process.exitCode).toBe(0);
    expect(calls(seen)).toEqual([
      "GET /v1/workspaces/W/docs/a.md",
      "DELETE /v1/workspaces/W/docs/a.md?baseVersionId=v1",
      "POST /v1/workspaces/W/docs/a.md/restore",
      "GET /v1/workspaces/W/deleted?pageSize=200",
    ]);
    expect(log.mock.calls.map((c) => String(c[0])).join("\n")).toContain("Restore it with: draftmesh doc restore a.md --ws W");
  });

  it("prints each verb's help with no site configured, and a usage error exits 2 without a request", async () => {
    for (const [argv, help] of [
      [["doc", "delete", "--help"], DOC_DELETE_HELP],
      [["doc", "restore", "-h"], DOC_RESTORE_HELP],
      [["ws", "deleted", "--help"], WS_DELETED_HELP],
    ] as const) {
      process.exitCode = undefined;
      await dispatchHostedCommand({ kind: "unconfigured", argv: [...argv] }, "tool");
      expect(log).toHaveBeenLastCalledWith(help);
      expect(process.exitCode).toBeUndefined();
    }
    await dispatchHostedCommand({ kind: "hosted", argv: ["doc", "delete", "a.md"], target: { origin: "https://a.example", token: PAT, source: "env" } }, "tool");
    expect(process.exitCode).toBe(2);
    expect(String(error.mock.calls.at(-1)?.[0])).toContain("--ws <workspace-id>");
  });

  it("lists the verbs in the doc and ws group help and the command summary", () => {
    const doc = formatVerbHelp(["doc"]) ?? "";
    expect(doc).toMatch(/\n {2}delete\s/);
    expect(doc).toMatch(/\n {2}restore\s/);
    expect(doc).toContain("  read");
    const ws = formatVerbHelp(["ws"]) ?? "";
    expect(ws).toMatch(/\n {2}deleted\s/);
    expect(ws).toMatch(/\n {2}export\s/);
    expect(HELP_TEXT).toContain("delete, and restore documents");
    expect(HELP_TEXT).toContain("list deleted files");
  });

  it("no help text promises anything offline or on this computer, or a permanent delete", () => {
    for (const text of [DOC_DELETE_HELP, DOC_RESTORE_HELP, WS_DELETED_HELP]) {
      expect(text).not.toMatch(/offline|local|your computer|on disk|permanent|purge|forever/i);
    }
    expect(DOC_DELETE_HELP).toContain("One path per call");
    expect(DOC_DELETE_HELP).toContain("draftmesh doc restore");
  });
});
