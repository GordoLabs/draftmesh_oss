/**
 * Issue #1243: a document path holding "\" is refused before anything is
 * written, at every hosted write door.
 *
 * `isSafeRelativePath` admits "\" as a POSIX filename character, but a
 * device's capture reads it as a separator, so a cloud file named with one
 * never lands on a member's computer as written. Every door that would CREATE
 * such a name (a save, a rename onto it) answers a typed, non-retryable
 * `path_refused` naming the separator, and nothing is committed. A door that
 * only acts on an existing document (a marker, a rollback) finds nothing
 * there. Reads stay open, so a name stored before the rule stays editable.
 *
 * Runs against the hosted store (#1407 Wave D): the workspace's
 * BackendDocStore on the hosted test host. The MCP save_doc / CLI doc save
 * case rode the local daemon's `/v1/mcp` door, deleted in #1407.
 */
import { afterEach, describe, expect, it } from "vitest";
import { BACKSLASH_PATH_REASON, REFUSED_LOCATION_REASON, classifyError } from "@draftmesh/contracts";
import { startHostedTestHost, type HostedTestHost } from "../../../../test/daemon/hosted-helpers.js";

const daemons: HostedTestHost[] = [];
afterEach(async () => {
  while (daemons.length > 0) await daemons.pop()?.close().catch(() => {});
});

const principal = { principalId: "01TEST", displayName: "Tester", email: "t@e.local", principalKind: "user" as const };
const REFUSED = { ok: false, error: { code: "path_refused", detail: BACKSLASH_PATH_REASON } };
const NOT_FOUND = { ok: false, error: { code: "not_found" } };
/** Read with "\" as a separator, `win\.md` names a dot-prefixed `.md`, which
 *  the hosted save refuses first (issue #1074): the same typed refusal. */
const DOT_REFUSED = { ok: false, error: { code: "path_refused", detail: REFUSED_LOCATION_REASON } };

async function freshWorkspace() {
  const host = await startHostedTestHost();
  daemons.push(host);
  const workspaceId = await host.createWorkspace();
  const store = host.docStore(workspaceId);
  /** The sync tip: unchanged means nothing was committed. */
  const tip = () => host.backend(workspaceId).head("main");
  return { host, store, tip, workspaceId };
}

describe("a path holding a backslash (#1243)", () => {
  it("is refused by every store write door before anything is committed", async () => {
    const { host, store, tip, workspaceId } = await freshWorkspace();
    const seeded = await store.save("refute/ok.md", { content: "# ok\n\nBody text.\n", baseVersionId: "" }, principal);
    if (!seeded.ok) throw new Error(`seed: ${JSON.stringify(seeded.error)}`);
    const v = seeded.value.versionId;
    const before = await tip();

    for (const [relPath, refusal] of [
      ["refute\\win.md", REFUSED],
      ["win\\.md", DOT_REFUSED],
      ["a/b\\c.md", REFUSED],
    ] as const) {
      for (const baseVersionId of ["", v]) {
        expect(await store.save(relPath, { content: "# win\n", baseVersionId }, principal), relPath).toEqual(refusal);
      }
    }
    expect(await store.rename({ from: "refute/ok.md", to: "refute\\moved.md", baseVersionId: v })).toEqual(REFUSED);
    // A marker or rollback acts on an existing document, and a name holding
    // "\" was never created: nothing is there to act on.
    expect(
      await store.addMarker(
        "refute\\ok.md",
        { type: "comment", anchor: { quote: "Body text." }, payload: { text: "hi" }, baseVersionId: v } as never,
        principal
      )
    ).toEqual(NOT_FOUND);
    expect(await store.rollback("refute\\ok.md", v)).toEqual(NOT_FOUND);
    expect(classifyError("path_refused")).toMatchObject({ retryable: false, action: "fix_request" });

    expect(await tip()).toBe(before);
    // The ordinary spelling is untouched and still saves.
    expect(await host.readDoc(workspaceId, "refute/ok.md")).toBe("# ok\n\nBody text.\n");
    const saved = await store.save("refute/win.md", { content: "# win\n", baseVersionId: "" }, principal);
    expect(saved.ok).toBe(true);
  });

  it("is refused over REST with a 400 that is not retryable", async () => {
    const { host, tip, workspaceId } = await freshWorkspace();
    const before = await tip();
    const res = await host.client("PUT", `/v1/workspaces/${workspaceId}/docs/refute%5Cwin3.md`, {
      content: "# win\n",
      baseVersionId: "",
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ code: "path_refused", retryable: false, detail: BACKSLASH_PATH_REASON });
    expect(await tip()).toBe(before);
  });
});
