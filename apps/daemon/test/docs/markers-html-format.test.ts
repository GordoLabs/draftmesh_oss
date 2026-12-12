/**
 * Wiring proof for format-aware marker splicing: the store must PASS the
 * document's relPath into computeAddMarker/computePatchMarker, not drop it.
 * Runs against the hosted store (#1407 Wave D): the workspace's
 * BackendDocStore on the hosted test host.
 *
 * The engine specs (packages/engine/test/docs/marker-ops-html.test.ts) cover
 * the html branch itself. Those would still pass if the daemon forgot to
 * thread the path — every store marker fixture is `.md`, where the threaded
 * and defaulted formats agree. This test uses an `.html` document whose anchor
 * sits inside a `<script>` block, which the markdown rules place differently
 * from the html rules, so it fails if the path is not threaded.
 */
import { describe, it, expect, afterEach } from "vitest";
import { parseMarkers } from "@draftmesh/contracts";
import type { DocStore } from "@draftmesh/engine/docs/doc-store";
import { startHostedTestHost, type HostedTestHost } from "../../../../test/daemon/hosted-helpers.js";

const daemons: HostedTestHost[] = [];
afterEach(async () => {
  while (daemons.length > 0) await daemons.pop()?.close().catch(() => {});
});

async function freshWorkspace(): Promise<{ store: DocStore; stored: (p: string) => Promise<string> }> {
  const host = await startHostedTestHost();
  daemons.push(host);
  const ws = await host.createWorkspace();
  return {
    store: host.docStore(ws),
    stored: async (p) => (await host.readDoc(ws, p)) ?? "",
  };
}
const PRINCIPAL = {
  principalId: "01TEST",
  displayName: "Tester",
  email: "t@e.local",
  principalKind: "user" as const,
};

const PAGE = `<!DOCTYPE html>
<html>
<body>
<script>
function f(a) { return a || a.x || a.y; }
function g(b) { return b || b.z || b.w; }
</script>
<p>Body text.</p>
</body>
</html>
`;

describe("the store threads the doc path into marker splicing (.html)", () => {
  it("places a marker anchored inside <script> after </script>, and keeps it safe across a patch", async () => {
    const { store, stored } = await freshWorkspace();

    const created = await store.save("page.html", { content: PAGE, baseVersionId: "" }, PRINCIPAL);
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const quote = "a || a.x";
    const added = await store.addMarker(
      "page.html",
      {
        type: "comment",
        baseVersionId: created.value.versionId,
        anchor: { quote, spliceByteOffset: PAGE.indexOf(quote) + quote.length },
        payload: { text: "why the fallback?" },
      } as never,
      PRINCIPAL
    );
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    // Assert on the ADD placement before patching — a later patch re-splices
    // and would otherwise repair a dropped path on the add call site.
    const afterAdd = await stored("page.html");
    const addScriptEnd = afterAdd.indexOf("</script>") + "</script>".length;
    const addParsed = parseMarkers(afterAdd);
    expect(addParsed.annotations).toHaveLength(1);
    expect(addParsed.annotations[0]!.spliceByteOffset).toBeGreaterThanOrEqual(addScriptEnd);

    const replied = await store.patchMarker(
      "page.html",
      added.value.marker.id,
      { baseVersionId: added.value.versionId, addReply: { text: "legacy callers" } } as never,
      PRINCIPAL
    );
    expect(replied.ok).toBe(true);
    if (!replied.ok) return;

    // The marker must sit outside the script block. Under the markdown rules
    // (what a dropped path would select) resolveTableSafeOffset reads the `||`
    // run as a table and leaves the marker INSIDE the script, where it would
    // render as literal JavaScript.
    const marker = replied.value.marker;
    expect(marker.replies).toHaveLength(1);
    expect(marker.orphaned).toBeFalsy();

    const onDisk = await stored("page.html");
    const scriptEnd = onDisk.indexOf("</script>") + "</script>".length;
    const parsed = parseMarkers(onDisk);
    expect(parsed.annotations).toHaveLength(1);
    expect(parsed.annotations[0]!.spliceByteOffset).toBeGreaterThanOrEqual(scriptEnd);
    // The script body survives verbatim.
    expect(onDisk).toContain("function f(a) { return a || a.x || a.y; }");
  });
});
