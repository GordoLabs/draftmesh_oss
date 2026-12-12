/**
 * The hosted save door's typed path refusals.
 *
 * #1152: a save under an existing FILE (`a.md/child.md`), or a file where a
 * folder of that name stands, used to fall into the outer catch as a
 * retryable `server_error`. It is now `path_refused`, naming the conflict.
 *
 * #1154: a case variant of a stored name (`refute/case.md` beside
 * `refute/Case.md`) would never land on a case-insensitive device as
 * written. Every door that would CREATE it (a save, a rename onto it) refuses
 * it up front, naming the canonical spelling; a door that only acts on an
 * existing document finds nothing at the variant. The check walks the sync
 * tip's names, which are case-sensitive on every host.
 *
 * Runs against the hosted store (#1407 Wave D): the workspace's
 * BackendDocStore on the hosted test host.
 */
import { afterEach, describe, expect, it } from "vitest";
import { classifyError } from "@draftmesh/contracts";
import { startHostedTestHost, type HostedTestHost } from "../../../../test/daemon/hosted-helpers.js";

const daemons: HostedTestHost[] = [];
afterEach(async () => {
  while (daemons.length > 0) await daemons.pop()?.close().catch(() => {});
});

const principal = { principalId: "01TEST", displayName: "Tester", email: "t@e.local", principalKind: "user" as const };
const NOT_FOUND = { ok: false, error: { code: "not_found" } };

async function freshStore() {
  const host = await startHostedTestHost();
  daemons.push(host);
  const ws = await host.createWorkspace();
  const store = host.docStore(ws);
  const create = async (relPath: string, content: string): Promise<string> => {
    const saved = await store.save(relPath, { content, baseVersionId: "" }, principal);
    if (!saved.ok) throw new Error(`seed ${relPath}: ${JSON.stringify(saved.error)}`);
    return saved.value.versionId;
  };
  /** The stored bytes at `relPath` on the sync tip; null when absent. */
  const stored = (relPath: string) => host.readDoc(ws, relPath);
  const seed = (relPath: string, content: string) => host.seedDoc(ws, relPath, content);
  return { store, create, stored, seed };
}

describe("a save under a file, or over a folder (#1152)", () => {
  it("refuses a document under an existing file with a typed, non-retryable path_refused", async () => {
    const { store, stored, create } = await freshStore();
    const v = await create("refute/a.md", "# a\n");
    for (const baseVersionId of ["", v]) {
      const result = await store.save("refute/a.md/child.md", { content: "# c\n", baseVersionId }, principal);
      expect(result).toEqual({
        ok: false,
        error: { code: "path_refused", detail: '"refute/a.md" is a file, so it can\'t contain "child.md"' },
      });
    }
    expect(classifyError("path_refused")).toMatchObject({ retryable: false, action: "fix_request" });
    // Nothing was written: the file is untouched and no folder appeared.
    expect(await stored("refute/a.md")).toBe("# a\n");
    expect(await stored("refute/a.md/child.md")).toBeNull();
    // Deeper still names the file that is in the way.
    const deeper = await store.save("refute/a.md/x/y.md", { content: "# y\n", baseVersionId: "" }, principal);
    expect(deeper).toMatchObject({ ok: false, error: { code: "path_refused", detail: '"refute/a.md" is a file, so it can\'t contain "x/y.md"' } });
  });

  it("refuses a file where a folder of that name already holds documents (the mirror case)", async () => {
    const { store, stored, create } = await freshStore();
    await create("refute/b.md/inner.md", "# inner\n");
    const result = await store.save("refute/b.md", { content: "# b\n", baseVersionId: "" }, principal);
    expect(result).toEqual({
      ok: false,
      error: { code: "path_refused", detail: "\"refute/b.md\" is a folder, so a file can't take its name" },
    });
    expect(await stored("refute/b.md/inner.md")).toBe("# inner\n");
  });

  it("refuses a rename under a file, or onto a folder, the same way (#1152)", async () => {
    const { store, create } = await freshStore();
    await create("other.md", "# other\n");
    await create("dir.md/inner.md", "# inner\n");
    const v = await create("x.md", "# x\n");
    expect(await store.rename({ from: "x.md", to: "other.md/y.md", baseVersionId: v })).toEqual({
      ok: false,
      error: { code: "path_refused", detail: '"other.md" is a file, so it can\'t contain "y.md"' },
    });
    expect(await store.rename({ from: "x.md", to: "dir.md", baseVersionId: v })).toEqual({
      ok: false,
      error: { code: "path_refused", detail: "\"dir.md\" is a folder, so a file can't take its name" },
    });
  });

  it("still creates an ordinary new document in a new folder", async () => {
    const { store, create } = await freshStore();
    await create("refute/a.md", "# a\n");
    const saved = await store.save("refute/sub/c.md", { content: "# c\n", baseVersionId: "" }, principal);
    expect(saved.ok).toBe(true);
  });
});

describe("a case variant of a stored name (#1154)", () => {
  const refused = (detail: string) => ({ ok: false, error: { code: "path_refused", detail } });
  const leaf = '"refute/case.md" differs only in case or accents from "refute/Case.md"';

  it("is refused at every creating door, naming the canonical path", async () => {
    const { store, stored, create } = await freshStore();
    const v = await create("refute/Case.md", "# Case\n\nBody text.\n");
    expect(await store.save("refute/case.md", { content: "# x\n", baseVersionId: v }, principal)).toEqual(refused(leaf));
    expect(await store.save("refute/case.md", { content: "# x\n", baseVersionId: "" }, principal)).toEqual(refused(leaf));
    const other = await create("refute/other.md", "# other\n");
    expect(await store.rename({ from: "refute/other.md", to: "refute/case.md", baseVersionId: other })).toEqual(
      refused(leaf)
    );
    // A door that acts on an existing document finds nothing at the variant.
    expect(await store.read("refute/case.md")).toEqual(NOT_FOUND);
    expect(await store.history("refute/case.md", { pageSize: 10, cursor: null })).toEqual(NOT_FOUND);
    expect(await store.readVersion("refute/case.md", v)).toEqual(NOT_FOUND);
    expect(
      await store.addMarker(
        "refute/case.md",
        { type: "comment", anchor: { quote: "Body text." }, payload: { text: "hi" }, baseVersionId: v } as never,
        principal
      )
    ).toEqual(NOT_FOUND);
    expect(await store.rollback("refute/case.md", v)).toEqual(NOT_FOUND);
    // A folder spelled another way is named at the folder.
    expect(await store.save("Refute/new.md", { content: "# x\n", baseVersionId: "" }, principal)).toEqual(
      refused('"Refute" differs only in case or accents from "refute"')
    );
    // No twin landed and the canonical bytes never changed.
    expect(await stored("refute/case.md")).toBeNull();
    expect(await stored("Refute/new.md")).toBeNull();
    expect(await stored("refute/Case.md")).toBe("# Case\n\nBody text.\n");
    // The canonical spelling still reads and saves.
    const read = await store.read("refute/Case.md");
    expect(read.ok).toBe(true);
    expect((await store.save("refute/Case.md", { content: "# Case\n\nEdited.\n", baseVersionId: v }, principal)).ok).toBe(true);
  });

  it("refuses an NFC name beside a stored NFD one", async () => {
    const { store, stored, seed } = await freshStore();
    const nfd = "cafe\u0301.md";
    await seed(nfd, "# café\n");
    expect(await store.save("caf\u00e9.md", { content: "# x\n", baseVersionId: "" }, principal)).toEqual(
      refused(`"caf\u00e9.md" differs only in case or accents from "${nfd}"`)
    );
    expect(await store.read("caf\u00e9.md")).toEqual(NOT_FOUND);
    expect(await stored("caf\u00e9.md")).toBeNull();
  });

  it("keeps a case-only rename, and two stored twins stay reachable as written", async () => {
    const { store, create, seed } = await freshStore();
    const v = await create("plan.md", "# plan\n");
    const renamed = await store.rename({ from: "plan.md", to: "PLAN.md", baseVersionId: v });
    expect(renamed.ok).toBe(true);
    // A device push can already hold both spellings; neither is refused.
    await seed("README.md", "upper\n");
    await seed("Readme.md", "mixed\n");
    expect(await store.read("README.md")).toMatchObject({ ok: true, value: { content: "upper\n" } });
    expect(await store.read("Readme.md")).toMatchObject({ ok: true, value: { content: "mixed\n" } });
  });
});
