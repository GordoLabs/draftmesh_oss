/**
 * Workspace shape and facts (issue #257 D2/D5): the widened frontmatter
 * reader, the root-shape detection the sweep derives for free, and the
 * workspace block the map renders at its root scope.
 */
import { describe, it, expect } from "vitest";
import type { DocListItem, WorkspaceMapFacts, WorkspaceSummary } from "@draftmesh/contracts";
import {
  buildWorkspaceMap,
  createMemoryWorkspaceMapStore,
  decorateWorkspaceSummary,
  deriveWorkspaceRoot,
  extractDocFacts,
  parseWorkspaceMapRequest,
  readFrontmatter,
  readSkillFrontmatter,
  refreshWorkspaceMap,
  workspaceRootShape,
  type MapSweepSource,
  type StoredMapDoc,
  type StoredWorkspaceMap,
} from "../src/docs/workspace-map.js";
import type { DocPageQuery, DocResult, ReadResult } from "../src/docs/doc-store.js";

interface Corpus {
  [path: string]: string;
}

function makeSource(corpus: Corpus): MapSweepSource {
  const items = (): DocListItem[] =>
    Object.keys(corpus)
      .sort()
      .map((path) => ({
        path,
        byteSize: Buffer.byteLength(corpus[path] as string, "utf8"),
        modifiedAt: "2026-09-12T00:00:00.000Z",
      }));
  return {
    async list(query: DocPageQuery) {
      const all = items();
      const start = query.cursor === null ? 0 : Number(query.cursor);
      const slice = all.slice(start, start + query.pageSize);
      const next = start + slice.length;
      return {
        ok: true,
        value: { docs: slice, nextCursor: next < all.length ? String(next) : null },
      } satisfies DocResult<{ docs: DocListItem[]; nextCursor: string | null }>;
    },
    async read(path: string): Promise<DocResult<ReadResult>> {
      const content = corpus[path];
      if (content === undefined) return { ok: false, error: { code: "not_found" } };
      return {
        ok: true,
        value: {
          encoding: "text",
          path,
          content,
          contentHash: `h:${Buffer.byteLength(content, "utf8")}`,
          versionId: "v1",
        } as ReadResult,
      };
    },
  };
}

const SKILL = `---
name: brand-voice
description: >
  Review copy against the brand voice.
  Use it when a draft is about to ship,

  or when auditing a page for tone.
---

# Brand voice

See [the checklist](references/checklist.md).
`;

describe("readFrontmatter", () => {
  it("reads the plain scalars it always did", () => {
    expect(readFrontmatter('title: "A doc"\ndescription: One line.')).toEqual({
      title: "A doc",
      description: "One line.",
    });
  });

  it("reads name as a third key", () => {
    expect(readFrontmatter("name: brand-voice").name).toBe("brand-voice");
  });

  it("folds a `>` block: newline between two lines is a space, a blank line stays a break", () => {
    const front = readFrontmatter(`name: x
description: >
  Review copy against the brand voice.
  Use it when a draft ships,

  or when auditing tone.
other: ignored`);
    expect(front.description).toBe(
      "Review copy against the brand voice. Use it when a draft ships,\n\nor when auditing tone."
    );
  });

  it("keeps the newlines of a `|` block, and honours a chomping indicator", () => {
    const front = readFrontmatter(`description: |-
  first
  second
`);
    expect(front.description).toBe("first\nsecond");
  });

  it("does not read a key spelled inside a block scalar's body", () => {
    const front = readFrontmatter(`description: |
  name: not-a-key
name: real-name`);
    expect(front.description).toBe("name: not-a-key");
    expect(front.name).toBe("real-name");
  });

  it("still ignores a key it does not know, and an empty value", () => {
    expect(readFrontmatter("author: someone\ntitle:")).toEqual({});
  });
});

describe("extractDocFacts with a folded description", () => {
  it("summarizes from the folded frontmatter rather than the body", () => {
    const facts = extractDocFacts("SKILL.md", SKILL);
    expect(facts.summarySource).toBe("frontmatter");
    expect(facts.summary).toContain("Review copy against the brand voice.");
  });
});

describe("readSkillFrontmatter", () => {
  it("reads the catalog pair through the markers", () => {
    const withMarker = SKILL.replace(
      "# Brand voice",
      '<!-- @draftmesh{"type":"comment","id":"m1","author":"Ada","principalKind":"user","timestamp":"2026-09-11T10:00:00.000Z","status":"open","payload":{"text":"noted"}} -->\n# Brand voice'
    );
    expect(readSkillFrontmatter(withMarker)).toEqual({
      name: "brand-voice",
      description:
        "Review copy against the brand voice. Use it when a draft is about to ship,\n\nor when auditing a page for tone.",
    });
  });

  it("answers undefined when there is no frontmatter at all", () => {
    expect(readSkillFrontmatter("# Just a document")).toBeUndefined();
  });
});

describe("deriveWorkspaceRoot", () => {
  const entry = (skillFront?: { name?: string; description?: string }): StoredMapDoc => ({
    title: "t",
    summary: "",
    summarySource: "none",
    headings: [],
    ...(skillFront !== undefined ? { skillFront } : {}),
  });

  it("calls a root SKILL.md with name + description a skill", () => {
    const root = deriveWorkspaceRoot({
      "SKILL.md": entry({ name: "brand-voice", description: "Review copy." }),
      "references/checklist.md": entry(),
    });
    expect(root.looksLike).toBe("skill");
    expect(root.skill).toEqual({ name: "brand-voice", description: "Review copy." });
  });

  it("says nothing at all for a SKILL.md missing half the catalog — not 'page'", () => {
    const root = deriveWorkspaceRoot({
      "SKILL.md": entry({ name: "brand-voice" }),
      "index.html": entry(),
    });
    expect(root.looksLike).toBeUndefined();
    expect(root.skill).toEqual({ name: "brand-voice" });
  });

  it("calls a root index.html a page, even beside other root html", () => {
    expect(
      deriveWorkspaceRoot({ "index.html": entry(), "old.html": entry(), "data.json": entry() }).looksLike
    ).toBe("page");
  });

  it("calls a lone root .html a page", () => {
    expect(deriveWorkspaceRoot({ "cost-model.html": entry(), "data.json": entry() }).looksLike).toBe("page");
  });

  it("says nothing for two root pages with no index, or for an ordinary folder", () => {
    expect(deriveWorkspaceRoot({ "a.html": entry(), "b.html": entry() }).looksLike).toBeUndefined();
    expect(deriveWorkspaceRoot({ "README.md": entry(), "specs/x.md": entry() }).looksLike).toBeUndefined();
    // A page one folder down is not the ROOT's shape.
    expect(deriveWorkspaceRoot({ "design/index.html": entry() }).looksLike).toBeUndefined();
  });

  // Issue #707 (agent-memory D1): a root MEMORY.md beside a memory/ folder.
  it("calls a root MEMORY.md beside a memory/ document a memory", () => {
    expect(deriveWorkspaceRoot({ "MEMORY.md": entry(), "memory/x.md": entry() })).toEqual({ looksLike: "memory" });
    expect(
      deriveWorkspaceRoot({ "MEMORY.md": entry(), "memory/deploy/2026-09-30-a.md": entry(), "index.html": entry() })
        .looksLike
    ).toBe("memory");
  });

  it("says nothing for MEMORY.md alone, or for a memory/ folder with no MEMORY.md", () => {
    expect(deriveWorkspaceRoot({ "MEMORY.md": entry() })).toEqual({});
    expect(deriveWorkspaceRoot({ "memory/x.md": entry(), "memory/README.md": entry() })).toEqual({});
    // A nested MEMORY.md is not the root's.
    expect(deriveWorkspaceRoot({ "notes/MEMORY.md": entry(), "memory/x.md": entry() })).toEqual({});
    // A root file merely NAMED like the folder is not under it.
    expect(deriveWorkspaceRoot({ "MEMORY.md": entry(), "memory.md": entry() })).toEqual({});
  });

  it("lets a root SKILL.md win over MEMORY.md", () => {
    const root = deriveWorkspaceRoot({
      "SKILL.md": entry({ name: "ops", description: "Run ops." }),
      "MEMORY.md": entry(),
      "memory/x.md": entry(),
    });
    expect(root.looksLike).toBe("skill");
  });
});

describe("the sweep stores the shape", () => {
  it("derives looksLike + the catalog and keeps them across a warm sweep", async () => {
    const store = createMemoryWorkspaceMapStore();
    const source = makeSource({ "SKILL.md": SKILL, "references/checklist.md": "# Checklist\n" });
    const first = await refreshWorkspaceMap(source, { workspaceId: "ws1", store });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.value.map.root?.looksLike).toBe("skill");
    expect(first.value.map.root?.skill?.name).toBe("brand-voice");

    // Second sweep: nothing changed, so nothing is re-read — the catalog must
    // survive on the entry rather than be recomputed from text nobody has.
    const warm = await refreshWorkspaceMap(source, { workspaceId: "ws1", store });
    expect(warm.ok).toBe(true);
    if (!warm.ok) return;
    expect(warm.value.map.docs["SKILL.md"]?.skillFront?.name).toBe("brand-voice");
    expect(workspaceRootShape(warm.value.map).looksLike).toBe("skill");
  });

  it("decorates a workspace row with looksLike, and leaves a row with no map untouched", async () => {
    const store = createMemoryWorkspaceMapStore();
    const refreshed = await refreshWorkspaceMap(makeSource({ "index.html": "<h1>Costs</h1>" }), {
      workspaceId: "ws2",
      store,
    });
    expect(refreshed.ok).toBe(true);
    if (!refreshed.ok) return;
    const summary: WorkspaceSummary = {
      ws: "ws2",
      path: "/tmp/ws2",
      state: "local_only",
      syncEnabled: false,
      availability: "available",
      preexistingGitDetected: false,
      writesNotice: "n/a",
      kind: null,
    };
    expect(decorateWorkspaceSummary(summary, refreshed.value.map).looksLike).toBe("page");
    expect(decorateWorkspaceSummary(summary, null).looksLike).toBeUndefined();
  });
});

describe("the map's workspace block", () => {
  const stored: StoredWorkspaceMap = {
    version: 1,
    docs: {
      "SKILL.md": {
        title: "Brand voice",
        summary: "Review copy against the brand voice.",
        summarySource: "frontmatter",
        headings: [],
        skillFront: { name: "brand-voice", description: "Review copy against the brand voice." },
      },
      "references/checklist.md": { title: "Checklist", summary: "", summarySource: "none", headings: [] },
    },
  };
  const facts: WorkspaceMapFacts = {
    kind: "skill",
    looksLike: "skill",
    links: [
      { ws: "01PARENT", relation: "part_of", direction: "parent", name: "DraftMesh Docs", kind: "project" },
      { ws: "01CHILD", relation: "part_of", direction: "child", name: "Pricing model", kind: "dashboard" },
    ],
    skill: { name: "brand-voice", description: "Review copy against the brand voice.", ok: true, problems: [] },
  };
  const request = (path: string) => {
    const parsed = parseWorkspaceMapRequest({ path, format: "markdown" });
    if (!parsed.ok) throw new Error("bad request fixture");
    return parsed.value;
  };

  it("renders kind, catalog and both link directions after the summary line", () => {
    const built = buildWorkspaceMap(stored, request(""), { facts });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.value.facts).toEqual(facts);
    const md = built.value.markdown ?? "";
    expect(md).toContain("**Kind:** skill — valid");
    expect(md).toContain("**name:** brand-voice");
    expect(md).toContain("**description:** Review copy against the brand voice.");
    expect(md).toContain("**Part of:** [DraftMesh Docs](draftmesh://workspaces/01PARENT/map) — project");
    expect(md).toContain("**Contains:** [Pricing model](draftmesh://workspaces/01CHILD/map) — dashboard");
    // The block sits above the counts sentence, where the summary line is.
    expect(md.indexOf("**Kind:**")).toBeLessThan(md.indexOf("documents in the workspace"));
  });

  it("marks a consented link, and drops the address of one the viewer cannot open (#264 D9)", () => {
    const built = buildWorkspaceMap(stored, request(""), {
      facts: {
        kind: null,
        links: [
          { ws: "01PEER", relation: "related", direction: "peer", name: "Reference docs", kind: null, consented: true },
          { ws: "01HIDDEN", relation: "part_of", direction: "child", name: "Their drafts", kind: "project", consented: true, reachable: false },
        ],
      },
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const md = built.value.markdown ?? "";
    expect(md).toContain("**Related:** [Reference docs](draftmesh://workspaces/01PEER/map) — project (linked by consent)");
    expect(md).toContain("**Contains:** Their drafts — project (linked by consent; not shared with you)");
    expect(md).not.toContain("01HIDDEN");
  });

  it("counts the problems of an invalid skill and spells an unchosen kind out", () => {
    const built = buildWorkspaceMap(stored, request(""), {
      facts: {
        kind: null,
        links: [],
        skill: {
          name: "Brand Voice",
          ok: false,
          problems: [{ code: "name_invalid", message: "no" }],
        },
      },
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.value.markdown).toContain("**Kind:** not chosen — 1 problem");
  });

  it("carries facts at the root scope only", () => {
    const folder = buildWorkspaceMap(stored, request("references"), { facts });
    expect(folder.ok).toBe(true);
    if (!folder.ok) return;
    expect(folder.value.facts).toBeUndefined();
    expect(folder.value.markdown).not.toContain("**Kind:**");
  });

  it("renders exactly as before when no facts are supplied", () => {
    const built = buildWorkspaceMap(stored, request(""), {});
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.value.facts).toBeUndefined();
    expect(built.value.markdown).not.toContain("**Kind:**");
  });
});
