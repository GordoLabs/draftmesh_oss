/**
 * Issue #883 — resolving an autodetected document reference against the
 * workspace list (spec D2: a link only when the target is listed) and
 * inferring the default repository for bare `#123` (spec D4).
 */
import { describe, it, expect } from "vitest";
import {
  createDocRefResolver,
  defaultRepoForMarkdown,
  inferDefaultRepo,
  parseFrontmatterRepository,
} from "../../src/workspaces/doc-ref-resolver";

const DOCS = [
  { path: "README.md" },
  { path: "product/overview.md" },
  { path: "product/notes.md" },
  { path: "specs/foo-design.md" },
  { path: "specs/notes.md" },
  { path: "guides/user_guide.md" },
  { path: "guides/my notes.md" },
  { path: "plans/2026-10-05-x.md" },
];

const complete = createDocRefResolver({ docs: DOCS, complete: true });
const partial = createDocRefResolver({ docs: DOCS, complete: false });

describe("createDocRefResolver.resolveDoc", () => {
  it("resolves an exact listed path relative to the current document's folder", () => {
    expect(complete.resolveDoc("product/a.md", { path: "overview.md" })).toBe("product/overview.md");
    expect(complete.resolveDoc("README.md", { path: "product/overview.md" })).toBe("product/overview.md");
    expect(complete.resolveDoc("product/a.md", { path: "./overview.md" })).toBe("product/overview.md");
  });

  it("resolves `..` against the folder and clamps at the workspace root", () => {
    expect(complete.resolveDoc("product/a.md", { path: "../specs/foo-design.md" })).toBe("specs/foo-design.md");
    expect(complete.resolveDoc("product/a.md", { path: "../../../README.md" })).toBe("README.md");
  });

  it("treats a leading `/` as the workspace root", () => {
    expect(complete.resolveDoc("specs/deep/x.md", { path: "/guides/user_guide.md" })).toBe("guides/user_guide.md");
    expect(complete.resolveDoc("specs/x.md", { path: "/overview.md" })).toBeNull();
  });

  it("falls back to a UNIQUE basename for a bare name, only on a complete list", () => {
    expect(complete.resolveDoc("plans/2026-10-05-x.md", { path: "overview.md" })).toBe("product/overview.md");
    expect(complete.resolveDoc("plans/2026-10-05-x.md", { path: "user_guide.md" })).toBe("guides/user_guide.md");
    // A partial list may be hiding a second `overview.md`.
    expect(partial.resolveDoc("plans/2026-10-05-x.md", { path: "overview.md" })).toBeNull();
    // …but an exact path still resolves on a partial list.
    expect(partial.resolveDoc("plans/x.md", { path: "/product/overview.md" })).toBe("product/overview.md");
    expect(partial.resolveDoc("product/x.md", { path: "overview.md" })).toBe("product/overview.md");
  });

  it("never guesses between two documents with the same basename", () => {
    expect(complete.resolveDoc("README.md", { path: "notes.md" })).toBeNull();
    // the folder-relative exact match still wins
    expect(complete.resolveDoc("specs/x.md", { path: "notes.md" })).toBe("specs/notes.md");
  });

  it("does not basename-match a token that said where to look", () => {
    expect(complete.resolveDoc("plans/x.md", { path: "./overview.md" })).toBeNull();
    expect(complete.resolveDoc("plans/x.md", { path: "/overview.md" })).toBeNull();
    expect(complete.resolveDoc("plans/x.md", { path: "other/overview.md" })).toBeNull();
  });

  it("percent-decodes, and a malformed escape is a literal `%` (unlisted → null)", () => {
    expect(complete.resolveDoc("guides/a.md", { path: "my%20notes.md" })).toBe("guides/my notes.md");
    expect(complete.resolveDoc("README.md", { path: "/guides/my%20notes.md" })).toBe("guides/my notes.md");
    expect(complete.resolveDoc("README.md", { path: "bad%E0%A4%A.md" })).toBeNull();
  });

  it("resolves a listed path whose literal `%` is a malformed escape", () => {
    const r = createDocRefResolver({ docs: [{ path: "reports/100%.md" }], complete: true });
    expect(r.resolveDoc("README.md", { path: "reports/100%.md" })).toBe("reports/100%.md");
    expect(r.resolveDoc("reports/a.md", { path: "100%.md" })).toBe("reports/100%.md");
  });

  it("resolves an encoded token to its decoded listed path", () => {
    const r = createDocRefResolver({ docs: [{ path: "my doc.md" }], complete: true });
    expect(r.resolveDoc("README.md", { path: "my%20doc.md" })).toBe("my doc.md");
  });

  it("prefers the raw exact listed path when both the raw and decoded forms are listed", () => {
    const r = createDocRefResolver({ docs: [{ path: "a b.md" }, { path: "a%20b.md" }], complete: true });
    expect(r.resolveDoc("README.md", { path: "a%20b.md" })).toBe("a%20b.md");
    expect(r.resolveDoc("README.md", { path: "a b.md" })).toBe("a b.md");
  });

  it("an unlisted target is null and a fragment does not affect resolution", () => {
    expect(complete.resolveDoc("README.md", { path: "missing.md" })).toBeNull();
    expect(complete.resolveDoc("README.md", { path: "product/overview.md#intro" })).toBe("product/overview.md");
  });

  it("basename matching is case-sensitive", () => {
    expect(complete.resolveDoc("plans/x.md", { path: "Overview.md" })).toBeNull();
  });

  it("carries the default repo (null when none is given)", () => {
    expect(complete.defaultRepo).toBeNull();
    const r = createDocRefResolver({ docs: [], complete: true, defaultRepo: { owner: "o", repo: "r" } });
    expect(r.defaultRepo).toEqual({ owner: "o", repo: "r" });
  });
});

describe("inferDefaultRepo", () => {
  it("frontmatter wins over links", () => {
    expect(
      inferDefaultRepo({
        frontmatterRepository: "ExampleCo/draftmesh_example",
        githubLinkHrefs: ["https://github.com/other/thing/issues/1"],
      })
    ).toEqual({ owner: "ExampleCo", repo: "draftmesh_example" });
    expect(inferDefaultRepo({ frontmatterRepository: "https://github.com/a/b.git", githubLinkHrefs: [] })).toEqual({
      owner: "a",
      repo: "b",
    });
  });

  it("uses the one repository every github.com link names", () => {
    expect(
      inferDefaultRepo({
        githubLinkHrefs: [
          "https://github.com/ExampleCo/draftmesh_example/issues/1",
          "https://example.com/x",
          "https://github.com/exampleco/DRAFTMESH_EXAMPLE/pull/2",
        ],
      })
    ).toEqual({ owner: "ExampleCo", repo: "draftmesh_example" });
  });

  it("ignores github.com links that name no repository (org boards, settings)", () => {
    expect(inferDefaultRepo({ githubLinkHrefs: ["https://github.com/orgs/ExampleCo/projects/2"] })).toBeNull();
    expect(
      inferDefaultRepo({
        githubLinkHrefs: [
          "https://github.com/orgs/ExampleCo/projects/2",
          "https://github.com/settings/tokens",
          "https://github.com/ExampleCo/draftmesh_example/issues/9",
        ],
      })
    ).toEqual({ owner: "ExampleCo", repo: "draftmesh_example" });
  });

  it("two repositories, or none, → null; an unusable frontmatter value falls through", () => {
    expect(
      inferDefaultRepo({
        githubLinkHrefs: ["https://github.com/a/b/issues/1", "https://github.com/a/c/issues/2"],
      })
    ).toBeNull();
    expect(inferDefaultRepo({ githubLinkHrefs: [] })).toBeNull();
    expect(inferDefaultRepo({ githubLinkHrefs: ["https://gitlab.com/a/b/issues/1"] })).toBeNull();
    expect(
      inferDefaultRepo({ frontmatterRepository: "not a repo", githubLinkHrefs: ["https://github.com/a/b"] })
    ).toEqual({ owner: "a", repo: "b" });
  });
});

describe("parseFrontmatterRepository", () => {
  it("reads repository: (or github:) from a closed leading block, tolerating quotes and comments", () => {
    expect(parseFrontmatterRepository("---\ntitle: X\nrepository: ExampleCo/draftmesh_example\n---\n# Body")).toBe(
      "ExampleCo/draftmesh_example"
    );
    expect(parseFrontmatterRepository('---\nrepository: "o/r"\n---\n')).toBe("o/r");
    expect(parseFrontmatterRepository("---\nrepository: 'o/r'\n---\n")).toBe("o/r");
    expect(parseFrontmatterRepository("---\ngithub: o/r # the repo\n---\n")).toBe("o/r");
    expect(parseFrontmatterRepository("---\ngithub: g/h\nrepository: o/r\n---\n")).toBe("o/r");
  });

  it("ignores frontmatter that is not leading, not closed, or nested", () => {
    expect(parseFrontmatterRepository("# Title\n---\nrepository: o/r\n---\n")).toBeNull();
    expect(parseFrontmatterRepository("---\nrepository: o/r\n")).toBeNull();
    expect(parseFrontmatterRepository("---\nmeta:\n  repository: o/r\n---\n")).toBeNull();
    expect(parseFrontmatterRepository("no frontmatter repository: o/r")).toBeNull();
  });
});

describe("defaultRepoForMarkdown", () => {
  it("reads frontmatter first, then the document's explicit GitHub links (not those in code)", () => {
    expect(defaultRepoForMarkdown("---\nrepository: o/r\n---\nSee #1.")).toEqual({ owner: "o", repo: "r" });
    expect(
      defaultRepoForMarkdown("See [x](https://github.com/a/b/issues/1) and https://github.com/a/b/pull/2.\n\n#3")
    ).toEqual({ owner: "a", repo: "b" });
    expect(
      defaultRepoForMarkdown("See [x](https://github.com/a/b/issues/1) and `https://github.com/c/d/pull/2`.")
    ).toEqual({ owner: "a", repo: "b" });
    expect(
      defaultRepoForMarkdown("See [x](https://github.com/a/b/issues/1) and [y](https://github.com/c/d/pull/2).")
    ).toBeNull();
    expect(defaultRepoForMarkdown("Just #12 here.")).toBeNull();
    // A URL inside frontmatter is not a link the document makes.
    expect(
      defaultRepoForMarkdown("---\nsource: https://github.com/x/y\n---\n\nSee [a](https://github.com/a/b/issues/1) and #3")
    ).toEqual({ owner: "a", repo: "b" });
    expect(defaultRepoForMarkdown("---\r\ntitle: t\r\n---\r\nSee https://github.com/a/b/pull/4")).toEqual({
      owner: "a",
      repo: "b",
    });
  });
});
