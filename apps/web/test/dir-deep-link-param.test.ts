// Unit tests for the directory deep-link parser/builder
// (`?openWs=<ws>&dir=<dirPath>`) and the folder-disclosure key expansion that
// turns a linked directory into the set of keys that reveal it.
//
// Path normalization is the load-bearing part: the keys seeded on boot must
// match the keys the rendered tree computes from buildDocTree's folder paths,
// which drop empty segments.

import { describe, expect, it } from "vitest";
import {
  parseDirDeepLink,
  buildDirDeepLinkHref,
  parseDeepLink,
} from "../src/workspaces/deep-link-param";
import { buildDocTree, folderDisclosureKeys } from "../src/workspaces/doc-tree";

const BASE = "http://localhost:4545/";

describe("parseDirDeepLink", () => {
  it("parses a plain workspace + directory link", () => {
    const result = parseDirDeepLink(`${BASE}?openWs=acme&dir=specs/api`);
    expect(result).toEqual({ ok: true, value: { ws: "acme", dirPath: "specs/api" } });
  });

  it.each([
    ["trailing slash", "specs/api/", "specs/api"],
    ["leading slash", "/specs/api", "specs/api"],
    ["doubled slash", "specs//api", "specs/api"],
    ["surrounding whitespace", "  specs/api  ", "specs/api"],
    ["single segment", "specs", "specs"],
  ])("normalizes %s", (_label, raw, expected) => {
    const result = parseDirDeepLink(`${BASE}?openWs=acme&dir=${encodeURIComponent(raw)}`);
    expect(result.ok && result.value.dirPath).toBe(expected);
  });

  it.each([
    ["no dir param", `${BASE}?openWs=acme`],
    ["empty dir", `${BASE}?openWs=acme&dir=`],
    ["root-only dir", `${BASE}?openWs=acme&dir=${encodeURIComponent("/")}`],
    ["whitespace dir", `${BASE}?openWs=acme&dir=${encodeURIComponent("   ")}`],
    ["no openWs", `${BASE}?dir=specs`],
    ["empty openWs", `${BASE}?openWs=&dir=specs`],
    ["not a URL", "not-a-url?openWs=acme&dir=specs"],
  ])("returns not-ok for %s", (_label, href) => {
    expect(parseDirDeepLink(href).ok).toBe(false);
  });

  it("ignores the fragment (directories have no section anchor)", () => {
    const result = parseDirDeepLink(`${BASE}?openWs=acme&dir=specs#retention`);
    expect(result).toEqual({ ok: true, value: { ws: "acme", dirPath: "specs" } });
  });

  it("does not make `doc` optional for parseDeepLink — a dir-only link is not a doc link", () => {
    // Guard against the regression where a dir link satisfies the document
    // boot path and opens a document with an empty path.
    expect(parseDeepLink(`${BASE}?openWs=acme&dir=specs`).ok).toBe(false);
  });

  it("round-trips through buildDirDeepLinkHref", () => {
    const href = buildDirDeepLinkHref(BASE, { ws: "acme", dirPath: "specs/api" });
    expect(parseDirDeepLink(href)).toEqual({
      ok: true,
      value: { ws: "acme", dirPath: "specs/api" },
    });
  });

  it("builds an href that percent-encodes path separators safely", () => {
    const href = buildDirDeepLinkHref(BASE, { ws: "acme", dirPath: "specs/api" });
    expect(new URL(href).searchParams.get("dir")).toBe("specs/api");
    expect(new URL(href).searchParams.get("openWs")).toBe("acme");
  });
});

describe("folderDisclosureKeys", () => {
  it("returns the folder plus every ancestor, outermost first", () => {
    expect(folderDisclosureKeys("acme", "a/b/c")).toEqual([
      "acme::folder::a",
      "acme::folder::a/b",
      "acme::folder::a/b/c",
    ]);
  });

  it("returns a single key for a top-level folder", () => {
    expect(folderDisclosureKeys("acme", "specs")).toEqual(["acme::folder::specs"]);
  });

  it("returns nothing for an empty path", () => {
    expect(folderDisclosureKeys("acme", "")).toEqual([]);
  });

  it("namespaces by workspace so same-named folders don't bleed", () => {
    expect(folderDisclosureKeys("wsA", "specs")).not.toEqual(folderDisclosureKeys("wsB", "specs"));
  });

  it("produces keys matching the folder paths buildDocTree actually creates", () => {
    // The whole point: these two must agree or nothing expands.
    const roots = buildDocTree([
      { path: "a/b/c/deep.md", byteSize: 1, modifiedAt: "2026-08-01T00:00:00.000Z" },
    ]);
    const treeFolderPaths: string[] = [];
    function walk(nodes: ReturnType<typeof buildDocTree>): void {
      for (const node of nodes) {
        if (node.kind === "folder") {
          treeFolderPaths.push(node.path);
          walk(node.children);
        }
      }
    }
    walk(roots);

    const parsed = parseDirDeepLink(`${BASE}?openWs=acme&dir=${encodeURIComponent("/a//b/c/")}`);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(folderDisclosureKeys("acme", parsed.value.dirPath)).toEqual(
      treeFolderPaths.map((p) => `acme::folder::${p}`)
    );
  });
});
