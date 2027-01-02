// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_FILE_TREE_VIEW,
  readFileTreeView,
  readFilesPaneWidth,
  readOpenFolders,
  readPinnedDocs,
  renamePinnedDoc,
  writeFileTreeView,
  writeFilesPaneWidth,
  writeOpenFolders,
  writePinnedDocs,
} from "../src/workspaces/file-tree-prefs";

beforeEach(() => window.localStorage.clear());

describe("file tree preferences", () => {
  it("starts from the defaults and keeps what was written", () => {
    expect(readFileTreeView()).toEqual(DEFAULT_FILE_TREE_VIEW);
    expect(readFilesPaneWidth()).toBeNull();
    writeFileTreeView({ labels: "names", sort: "recent" });
    writeFilesPaneWidth(320);
    expect(readFileTreeView()).toEqual({ labels: "names", sort: "recent" });
    expect(readFilesPaneWidth()).toBe(320);
  });

  it("keeps each workspace's folders and pins apart", () => {
    writeOpenFolders("a", ["specs", "specs/api"]);
    writePinnedDocs("b", ["x.md"]);
    expect(readOpenFolders("a")).toEqual(["specs", "specs/api"]);
    expect(readOpenFolders("b")).toEqual([]);
    expect(readPinnedDocs("a")).toEqual([]);
  });

  it("moves a pin with its document, and never pins one twice", () => {
    writePinnedDocs("a", ["x.md", "y.md"]);
    renamePinnedDoc("a", "x.md", "specs/x.md");
    expect(readPinnedDocs("a")).toEqual(["specs/x.md", "y.md"]);
    renamePinnedDoc("a", "y.md", "specs/x.md");
    expect(readPinnedDocs("a")).toEqual(["specs/x.md"]);
    renamePinnedDoc("a", "gone.md", "z.md");
    expect(readPinnedDocs("a")).toEqual(["specs/x.md"]);
  });

  it("ignores stored values of the wrong shape", () => {
    writeOpenFolders("a", ["specs"]);
    for (const key of Object.keys(window.localStorage)) window.localStorage.setItem(key, '{"labels":7}');
    expect(readOpenFolders("a")).toEqual([]);
    window.localStorage.setItem("dm.fileTree.view", "not json");
    expect(readFileTreeView()).toEqual(DEFAULT_FILE_TREE_VIEW);
  });

  it("works without storage", () => {
    const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(() => writePinnedDocs("a", ["x.md"])).not.toThrow();
    spy.mockRestore();
  });
});
