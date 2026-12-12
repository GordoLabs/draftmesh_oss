import { describe, expect, it } from "vitest";
import { docStoreContractCases } from "../src/docs/doc-store-contract.js";
import type {
  DocPrincipal,
  DocResult,
  DocStore,
  ReadResult,
  SaveDocBody,
  VersionContentResult,
} from "../src/docs/doc-store.js";
import type { VersionHistoryPage } from "../src/history/version-history.js";
import { credentialScanDecorator } from "../src/docs/credential-scan.js";
import {
  MEMORY_ARCHIVE_DIR,
  MEMORY_DIR,
  MEMORY_ENTRY_DOC,
  MEMORY_PROPOSED_DIR,
  MEMORY_SCAFFOLD,
  MEMORY_TOPIC_README,
  classifyMemoryPath,
  firstSentence,
  isMemoryArchivedPath,
  isMemoryEntryPath,
  isMemoryEntryTooLarge,
  isMemoryProposedPath,
  memoryEntryBodyBytes,
  memoryEntryPath,
  parseMemoryEntry,
  rememberEntry,
  renderMemoryBy,
  renderMemoryEntry,
  slugMemoryTitle,
  slugMemoryTopic,
  topicReadmePlaceholder,
} from "../src/docs/memory.js";
import { extractDocFacts, readFrontmatter } from "../src/docs/workspace-map.js";

// ---------------------------------------------------------------------------
// An in-memory DocStore: create/overwrite/remove with the save base rules,
// per-path history that survives a remove.
// ---------------------------------------------------------------------------

interface Version {
  versionId: string;
  content: string | null; // null = removed at this version
}

interface FakeStore {
  store: DocStore;
  saves: { path: string; body: SaveDocBody; principal: DocPrincipal }[];
  reads: string[];
}

function makeFakeStore(opts: { withRemove?: boolean } = {}): FakeStore {
  const docs = new Map<string, Version[]>();
  const saves: FakeStore["saves"] = [];
  const reads: string[] = [];
  let counter = 0;
  const nextId = (): string => `v${++counter}`;
  const tip = (path: string): Version | undefined => docs.get(path)?.at(-1);
  const live = (path: string): Version | undefined => {
    const t = tip(path);
    return t !== undefined && t.content !== null ? t : undefined;
  };
  const push = (path: string, content: string | null): string => {
    const versionId = nextId();
    docs.set(path, [...(docs.get(path) ?? []), { versionId, content }]);
    return versionId;
  };
  const unsupported = async (): Promise<never> => {
    throw new Error("not in the fake");
  };

  const store = {
    async list() {
      const paths = [...docs.keys()].filter((p) => live(p) !== undefined).sort();
      return {
        ok: true,
        value: { docs: paths.map((path) => ({ path, byteSize: 0, modifiedAt: "" })), nextCursor: null },
      };
    },
    async read(path: string): Promise<DocResult<ReadResult>> {
      reads.push(path);
      const v = live(path);
      if (v === undefined) return { ok: false, error: { code: "not_found" } };
      return {
        ok: true,
        value: {
          encoding: "text",
          path,
          content: v.content as string,
          markers: [],
          degradedCount: 0,
          duplicateIdCount: 0,
          versionId: v.versionId,
          contentHash: `sha256:${v.versionId}`,
        },
      };
    },
    async readVersion(path: string, versionId: string): Promise<DocResult<VersionContentResult>> {
      const v = docs.get(path)?.find((x) => x.versionId === versionId);
      if (v === undefined || v.content === null) return { ok: false, error: { code: "not_found" } };
      return { ok: true, value: { encoding: "text", content: v.content } };
    },
    async save(path: string, body: SaveDocBody, principal: DocPrincipal) {
      saves.push({ path, body, principal });
      const v = live(path);
      if (v === undefined) {
        if (body.baseVersionId !== "") return { ok: false, error: { code: "not_found" } };
        return { ok: true, value: { versionId: push(path, body.content ?? "") } };
      }
      if (body.baseVersionId === "") return { ok: false, error: { code: "base_required" } };
      if (body.baseVersionId !== v.versionId) return { ok: false, error: { code: "precondition_failed" } };
      return { ok: true, value: { versionId: push(path, body.content ?? "") } };
    },
    async history(path: string): Promise<DocResult<VersionHistoryPage>> {
      const versions = docs.get(path);
      if (versions === undefined) return { ok: false, error: { code: "not_found" } };
      return {
        ok: true,
        value: {
          items: [...versions].reverse().map((v) => ({
            versionId: v.versionId,
            when: "",
            whatChanged: v.content === null ? "removed" : "saved",
            principal: "fake",
          })),
          hasMore: false,
          nextCursor: null,
        },
      };
    },
    ...(opts.withRemove === true
      ? {
          async remove(path: string, baseVersionId: string): Promise<DocResult<{ versionId: string }>> {
            const v = live(path);
            if (v === undefined) return { ok: false, error: { code: "not_found" } };
            if (baseVersionId === "") return { ok: false, error: { code: "base_required" } };
            if (baseVersionId !== v.versionId) return { ok: false, error: { code: "precondition_failed" } };
            return { ok: true, value: { versionId: push(path, null) } };
          },
        }
      : {}),
    rollback: unsupported,
    addMarker: unsupported,
    patchMarker: unsupported,
    decideSuggestion: unsupported,
    queryMarkers: unsupported,
    recordApproval: unsupported,
    rename: unsupported,
  } as unknown as DocStore;
  return { store, saves, reads };
}

async function seed(fake: FakeStore, path: string, content: string): Promise<void> {
  const r = await fake.store.save(path, { content, baseVersionId: "" }, PRINCIPAL);
  expect(r.ok).toBe(true);
  fake.saves.length = 0;
}

const PRINCIPAL: DocPrincipal = { principalId: "u1", displayName: "Dana Lee", email: null, principalKind: "user" };
const AGENT_FIELDS = { author: "Aria", principalKind: "agent" as const, principalId: "agent-1" };
const NOW = new Date("2026-09-30T01:14:09.512Z");

// ---------------------------------------------------------------------------

describe("constants", () => {
  it("name the D2 layout", () => {
    expect([MEMORY_ENTRY_DOC, MEMORY_DIR, MEMORY_PROPOSED_DIR, MEMORY_ARCHIVE_DIR, MEMORY_TOPIC_README]).toEqual([
      "MEMORY.md",
      "memory",
      "proposed",
      "archive",
      "README.md",
    ]);
  });
});

describe("slugMemoryTopic / slugMemoryTitle", () => {
  it("lowercases, keeps [a-z0-9-], collapses runs and trims dashes", () => {
    expect(slugMemoryTopic("  Deploy & Release!! ")).toBe("deploy-release");
    expect(slugMemoryTopic("--a__b--c--")).toBe("a-b-c");
    expect(slugMemoryTitle("Bundle dir must be ABSOLUTE.")).toBe("bundle-dir-must-be-absolute");
  });

  it("folds diacritics and drops what cannot be slugged", () => {
    expect(slugMemoryTopic("Déjà Vu")).toBe("deja-vu");
    expect(slugMemoryTopic("日本語")).toBe("");
    expect(slugMemoryTitle("🚀🚀")).toBe("");
    expect(slugMemoryTitle("日本 rollout 🚀 v2")).toBe("rollout-v2");
    expect(slugMemoryTopic("")).toBe("");
  });

  it("caps topics at 48 and titles at 64, never ending on a dash", () => {
    const long = "abcdefghij ".repeat(10);
    const topic = slugMemoryTopic(long);
    const title = slugMemoryTitle(long);
    expect(topic.length).toBeLessThanOrEqual(48);
    expect(title.length).toBeLessThanOrEqual(64);
    expect(topic.endsWith("-")).toBe(false);
    expect(title.endsWith("-")).toBe(false);
    expect(slugMemoryTopic("x".repeat(60))).toHaveLength(48);
    expect(slugMemoryTitle("x".repeat(80))).toHaveLength(64);
  });
});

describe("memoryEntryPath", () => {
  it("renders the live and proposed shapes, date in UTC", () => {
    const late = new Date("2026-09-30T23:30:00-05:00"); // Oct 1 in UTC
    expect(memoryEntryPath({ topic: "deploy", title: "Bundle dir", date: NOW, proposed: false })).toBe(
      "memory/deploy/2026-09-30-bundle-dir.md"
    );
    expect(memoryEntryPath({ topic: "deploy", title: "Bundle dir", date: late, proposed: true })).toBe(
      "memory/deploy/proposed/2026-10-01-bundle-dir.md"
    );
  });

  it("appends -n for suffix 2+, nothing for 1", () => {
    const base = { topic: "t", title: "x", date: NOW, proposed: false };
    expect(memoryEntryPath({ ...base, suffix: 1 })).toBe("memory/t/2026-09-30-x.md");
    expect(memoryEntryPath({ ...base, suffix: 2 })).toBe("memory/t/2026-09-30-x-2.md");
    expect(memoryEntryPath({ ...base, suffix: 3, proposed: true })).toBe("memory/t/proposed/2026-09-30-x-3.md");
  });
});

describe("classifyMemoryPath", () => {
  it.each([
    ["memory/deploy/2026-09-30-bundle-dir.md", "entry", "deploy"],
    ["memory/deploy/2026-09-30-bundle-dir-2.md", "entry", "deploy"],
    ["memory/deploy/proposed/2026-09-30-swap.md", "proposed", "deploy"],
    ["memory/archive/deploy/2026-08-01-old.md", "archived", "deploy"],
    ["memory/archive/notes.md", "archived", undefined],
    ["memory/deploy/README.md", "topic_readme", "deploy"],
    ["memory/README.md", "memory_readme", undefined],
    ["MEMORY.md", "entry_doc", undefined],
  ])("%s → %s", (path, kind, topic) => {
    expect(classifyMemoryPath(path)).toEqual(topic === undefined ? { kind } : { kind, topic });
  });

  it.each([
    "README.md",
    "notes/MEMORY.md",
    "memory/deploy/notes.md",
    "memory/deploy/2026-09-30-Upper.md",
    "memory/deploy/proposed/README.md",
    "memory/deploy/sub/2026-09-30-x.md",
    "memory/proposed/2026-09-30-x.md",
    "memory/x.md",
    "memory",
    "memory/",
    "/memory/deploy/2026-09-30-x.md",
    "/MEMORY.md",
    "memory/../memory/deploy/2026-09-30-x.md",
    "memory/deploy/../archive/2026-09-30-x.md",
    "memory/./deploy/2026-09-30-x.md",
    "../MEMORY.md",
    "memory\\deploy\\2026-09-30-x.md",
    "memory//deploy/2026-09-30-x.md",
    "",
  ])("%s → other", (path) => {
    expect(classifyMemoryPath(path)).toEqual({ kind: "other" });
  });

  it("exposes the predicates as thin wrappers", () => {
    expect(isMemoryEntryPath("memory/a/2026-09-30-x.md")).toBe(true);
    expect(isMemoryEntryPath("memory/a/proposed/2026-09-30-x.md")).toBe(false);
    expect(isMemoryProposedPath("memory/a/proposed/2026-09-30-x.md")).toBe(true);
    expect(isMemoryArchivedPath("memory/archive/a/2026-09-30-x.md")).toBe(true);
    expect(isMemoryArchivedPath("memory/a/2026-09-30-x.md")).toBe(false);
  });
});

describe("renderMemoryEntry / parseMemoryEntry", () => {
  const fields = {
    title: "Bundle dir must be absolute",
    description: "DRAFTMESH_BUNDLE_DIR fails with ENOENT when relative.",
    topic: "deploy",
    remembered: "2026-09-30T01:14:09Z",
    by: "Aria (agent) for Dana Lee",
    source: "example-repo/AGENTS.md",
    body: "`DRAFTMESH_BUNDLE_DIR` must be absolute.\n\nSecond paragraph.",
  };

  it("renders the D2 document", () => {
    expect(renderMemoryEntry(fields)).toBe(
      [
        "---",
        "type: Memory",
        "title: Bundle dir must be absolute",
        "description: DRAFTMESH_BUNDLE_DIR fails with ENOENT when relative.",
        "topic: deploy",
        'remembered: "2026-09-30T01:14:09Z"',
        "by: Aria (agent) for Dana Lee",
        "source: example-repo/AGENTS.md",
        "---",
        "# Bundle dir must be absolute",
        "",
        "`DRAFTMESH_BUNDLE_DIR` must be absolute.",
        "",
        "Second paragraph.",
        "",
      ].join("\n")
    );
  });

  it("omits source when absent, and round-trips", () => {
    const { source: _omit, ...noSource } = fields;
    const rendered = renderMemoryEntry(noSource);
    expect(rendered).not.toContain("source:");
    expect(parseMemoryEntry(rendered)).toEqual(noSource);
    expect(parseMemoryEntry(renderMemoryEntry(fields))).toEqual(fields);
  });

  it("flattens values to one line: CR/LF stripped, whitespace collapsed", () => {
    const rendered = renderMemoryEntry({ ...fields, title: "Two\r\nlines\t here", description: "a\n\nb" });
    expect(rendered).toContain("\ntitle: Two lines here\n");
    expect(rendered).toContain("\ndescription: a b\n");
    expect(rendered).toContain("\n# Two lines here\n");
    // A newline cannot smuggle in a key.
    const injected = renderMemoryEntry({ ...fields, title: "x\nby: Someone Else" });
    expect(parseMemoryEntry(injected).by).toBe(fields.by);
  });

  it("quotes a value with ':' or a YAML-special start, and parse unquotes it", () => {
    const tricky = {
      ...fields,
      title: "Deploy: the rule",
      description: '"Quoted" start and a \\ backslash',
      source: "- a list-looking value",
    };
    const rendered = renderMemoryEntry(tricky);
    expect(rendered).toContain('\ntitle: "Deploy: the rule"\n');
    expect(rendered).toContain("\nsource: \"- a list-looking value\"\n");
    const parsed = parseMemoryEntry(rendered);
    expect(parsed.title).toBe(tricky.title);
    expect(parsed.description).toBe(tricky.description);
    expect(parsed.source).toBe(tricky.source);
    // A value with every quote kind falls back to JSON quoting and still round-trips.
    const both = { ...fields, title: `It's "odd": yes` };
    expect(parseMemoryEntry(renderMemoryEntry(both)).title).toBe(both.title);
  });

  it("the workspace map's frontmatter reader sees the exact title and description (invariant 4)", () => {
    for (const title of ["Plain title", "Deploy: the rule", 'A: "b"', "# not a heading", "C:\\path\\x"]) {
      const description = `${title} — described: yes`;
      const rendered = renderMemoryEntry({ ...fields, title, description });
      const block = /^---\n([\s\S]*?)\n---\n/.exec(rendered)?.[1] ?? "";
      const facts = readFrontmatter(block);
      expect(facts.title).toBe(title);
      expect(facts.description).toBe(description);
    }
  });

  it("the map's own extraction shows the entry by its frontmatter title and description", () => {
    for (const title of ["Bundle dir must be absolute", "Deploy: the rule", 'A: "b"']) {
      const description = `Why ${title} matters: a reason.`;
      const facts = extractDocFacts(
        "memory/deploy/2026-09-30-x.md",
        renderMemoryEntry({ ...fields, title, description })
      );
      expect(facts.title).toBe(title);
      expect(facts.summary).toBe(description);
    }
  });

  it("parses a document with no frontmatter as all body, and CRLF input", () => {
    expect(parseMemoryEntry("# Hand written\n\ntext\n")).toEqual({ body: "# Hand written\n\ntext\n" });
    const crlf = renderMemoryEntry(fields).replace(/\n/g, "\r\n");
    expect(parseMemoryEntry(crlf)).toEqual(fields);
  });

  it("keeps a heading that is not the title", () => {
    const doc = "---\ntitle: T\n---\n# Other\n\nbody\n";
    expect(parseMemoryEntry(doc)).toEqual({ title: "T", body: "# Other\n\nbody" });
  });
});

describe("firstSentence", () => {
  it("stops at a sentence end, not inside build.mjs", () => {
    expect(
      firstSentence(
        "DRAFTMESH_BUNDLE_DIR fails with ENOENT when relative, because pnpm --filter runs build.mjs from apps/daemon. Then more."
      )
    ).toBe("DRAFTMESH_BUNDLE_DIR fails with ENOENT when relative, because pnpm --filter runs build.mjs from apps/daemon.");
  });

  it("stops at ! and ? and at the first line break", () => {
    expect(firstSentence("Never do this! Ever.")).toBe("Never do this!");
    expect(firstSentence("Why? Because.")).toBe("Why?");
    expect(firstSentence("\n\n  first line without a stop\nsecond line.")).toBe("first line without a stop");
    expect(firstSentence("collapses   inner\t whitespace. x")).toBe("collapses inner whitespace.");
    expect(firstSentence("   ")).toBe("");
  });

  it("clamps to max including the ellipsis", () => {
    const out = firstSentence("a".repeat(300));
    expect(out).toHaveLength(200);
    expect(out.endsWith("…")).toBe(true);
    expect(firstSentence("abcdefghij", 5)).toBe("abcd…");
    expect(firstSentence("short.", 5 + 1)).toBe("short.");
  });
});

describe("renderMemoryBy", () => {
  it("renders the three forms", () => {
    expect(renderMemoryBy({ actorName: "Aria", actorKind: "agent", onBehalfOf: "Dana Lee" })).toBe(
      "Aria (agent) for Dana Lee"
    );
    expect(renderMemoryBy({ actorName: "Aria", actorKind: "agent" })).toBe("Aria (agent)");
    expect(renderMemoryBy({ actorName: "Dana Lee", actorKind: "user" })).toBe("Dana Lee");
  });
});

describe("entry size", () => {
  it("counts UTF-8 bytes against the 4096 cap", () => {
    expect(memoryEntryBodyBytes("é")).toBe(2);
    expect(isMemoryEntryTooLarge("x".repeat(4096))).toBe(false);
    expect(isMemoryEntryTooLarge("x".repeat(4097))).toBe(true);
    expect(isMemoryEntryTooLarge("é".repeat(2049))).toBe(true);
  });
});

describe("MEMORY_SCAFFOLD", () => {
  it("seeds MEMORY.md (≤ 2 KB), the folder README and two topic placeholders", () => {
    expect(MEMORY_SCAFFOLD.map((f) => f.path)).toEqual([
      "MEMORY.md",
      "memory/README.md",
      "memory/decisions/README.md",
      "memory/learnings/README.md",
    ]);
    const memoryDoc = MEMORY_SCAFFOLD[0]!.content;
    expect(Buffer.byteLength(memoryDoc, "utf8")).toBeLessThanOrEqual(2048);
    expect(memoryDoc).toMatch(/README\.md/);
    expect(memoryDoc.toLowerCase()).toMatch(/retract/);
    expect(MEMORY_SCAFFOLD[1]!.content.trim().split("\n")).toHaveLength(1);
    expect(MEMORY_SCAFFOLD[2]!.content).toBe(topicReadmePlaceholder("decisions"));
    expect(MEMORY_SCAFFOLD[3]!.content).toBe(topicReadmePlaceholder("learnings"));
    expect(topicReadmePlaceholder("deploy")).toBe("What we currently believe about deploy. Nothing consolidated yet.\n");
  });

  it("classifies its own paths", () => {
    expect(MEMORY_SCAFFOLD.map((f) => classifyMemoryPath(f.path).kind)).toEqual([
      "entry_doc",
      "memory_readme",
      "topic_readme",
      "topic_readme",
    ]);
  });
});

// ---------------------------------------------------------------------------
// rememberEntry
// ---------------------------------------------------------------------------

const ctxFor = (policy: "direct" | "propose" | "off", extra: { uiUrlFor?: (path: string) => string } = {}) => ({
  policy,
  by: "Aria (agent) for Dana Lee",
  principal: PRINCIPAL,
  authorFields: AGENT_FIELDS,
  now: NOW,
  ...extra,
});

describe("rememberEntry", () => {
  const input = { topic: "Deploy", title: "Bundle dir must be absolute", text: "Use an absolute path. Always." };

  it("off → memory_policy_off, nothing read or saved", async () => {
    const fake = makeFakeStore();
    const r = await rememberEntry(fake.store, input, ctxFor("off"));
    expect(r).toEqual({ ok: false, error: { code: "memory_policy_off" } });
    expect(fake.saves).toHaveLength(0);
    expect(fake.reads).toHaveLength(0);
  });

  it("direct → saves the dated entry first, then creates the topic README", async () => {
    const fake = makeFakeStore();
    const r = await rememberEntry(fake.store, input, ctxFor("direct", { uiUrlFor: (p: string) => `ui://${p}` }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.path).toBe("memory/deploy/2026-09-30-bundle-dir-must-be-absolute.md");
    expect(r.value.status).toBe("added");
    expect(r.value.uiUrl).toBe("ui://memory/deploy/2026-09-30-bundle-dir-must-be-absolute.md");
    expect(fake.saves.map((s) => s.path)).toEqual([r.value.path, "memory/deploy/README.md"]);
    expect(r.value.readmeCreated).toBe(true);
    expect(fake.saves[1]!.body.content).toBe(topicReadmePlaceholder("deploy"));
    for (const s of fake.saves) {
      expect(s.body.baseVersionId).toBe("");
      expect(s.body).toMatchObject(AGENT_FIELDS);
      expect(s.principal).toBe(PRINCIPAL);
    }
    const entry = parseMemoryEntry(fake.saves[0]!.body.content ?? "");
    expect(entry).toEqual({
      title: "Bundle dir must be absolute",
      description: "Use an absolute path.",
      topic: "deploy",
      remembered: "2026-09-30T01:14:09Z",
      by: "Aria (agent) for Dana Lee",
      body: "Use an absolute path. Always.",
    });
  });

  it("does not re-save a README that exists", async () => {
    const fake = makeFakeStore();
    await seed(fake, "memory/deploy/README.md", "Curated belief.\n");
    const r = await rememberEntry(fake.store, input, ctxFor("direct"));
    expect(r.ok).toBe(true);
    expect(fake.saves.map((s) => s.path)).toEqual(["memory/deploy/2026-09-30-bundle-dir-must-be-absolute.md"]);
  });

  it("by: comes from ctx.by, never from the input", async () => {
    const fake = makeFakeStore();
    const forged = { ...input, by: "The CEO", description: "d", source: "src\nby: The CEO" } as typeof input;
    const r = await rememberEntry(fake.store, forged, ctxFor("direct"));
    expect(r.ok).toBe(true);
    const entry = parseMemoryEntry(fake.saves[0]!.body.content ?? "");
    expect(entry.by).toBe("Aria (agent) for Dana Lee");
    expect(entry.description).toBe("d");
    expect(entry.source).toBe("src by: The CEO");
  });

  it("propose → the proposed/ path and status proposed", async () => {
    const fake = makeFakeStore();
    const r = await rememberEntry(fake.store, input, ctxFor("propose"));
    expect(r).toMatchObject({
      ok: true,
      value: { path: "memory/deploy/proposed/2026-09-30-bundle-dir-must-be-absolute.md", status: "proposed" },
    });
    if (r.ok) expect(r.value.uiUrl).toBeUndefined();
  });

  it("same-day collisions suffix -2 then -3", async () => {
    const fake = makeFakeStore();
    const paths: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const r = await rememberEntry(fake.store, input, ctxFor("direct"));
      expect(r.ok).toBe(true);
      if (r.ok) paths.push(r.value.path);
    }
    expect(paths).toEqual([
      "memory/deploy/2026-09-30-bundle-dir-must-be-absolute.md",
      "memory/deploy/2026-09-30-bundle-dir-must-be-absolute-2.md",
      "memory/deploy/2026-09-30-bundle-dir-must-be-absolute-3.md",
    ]);
    // The README was created once.
    expect(fake.saves.filter((s) => s.path.endsWith("README.md"))).toHaveLength(1);
  });

  it("a text over 4096 bytes → memory_entry_too_large, nothing saved", async () => {
    const fake = makeFakeStore();
    const r = await rememberEntry(fake.store, { ...input, text: "x".repeat(4097) }, ctxFor("direct"));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("memory_entry_too_large");
    expect(fake.saves).toHaveLength(0);
    const exact = await rememberEntry(makeFakeStore().store, { ...input, text: "x".repeat(4096) }, ctxFor("direct"));
    expect(exact.ok).toBe(true);
  });

  it.each([
    [{ topic: "!!!" }, "topic"],
    [{ topic: "Archive" }, "topic"],
    [{ topic: "proposed" }, "topic"],
    [{ title: "   " }, "title"],
    [{ title: "🚀" }, "title"],
    [{ text: "  \n " }, "text"],
  ])("refuses %j as bad_request %s, nothing saved", async (patch, detail) => {
    const fake = makeFakeStore();
    const r = await rememberEntry(fake.store, { ...input, ...patch }, ctxFor("direct"));
    expect(r).toEqual({ ok: false, error: { code: "bad_request", detail } });
    expect(fake.saves).toHaveLength(0);
  });

  it("returns a read error other than not_found instead of treating the path as free", async () => {
    const fake = makeFakeStore();
    const store = { ...fake.store, read: async () => ({ ok: false as const, error: { code: "forbidden" as const } }) };
    const r = await rememberEntry(store, input, ctxFor("direct"));
    expect(r).toEqual({ ok: false, error: { code: "forbidden" } });
    expect(fake.saves).toHaveLength(0);
  });

  it("writes only through the store it is handed: the credential tripwire refuses the entry", async () => {
    const fake = makeFakeStore();
    const key = ["AK", "IA", "Q".repeat(16)].join("");
    const refused: string[] = [];
    const guarded = credentialScanDecorator(fake.store, { onRefused: (kind) => refused.push(kind) });
    const r = await rememberEntry(guarded, { ...input, text: `The deploy key is ${key}.` }, ctxFor("direct"));
    expect(r).toEqual({ ok: false, error: { code: "memory_secret_detected", detail: "aws_access_key" } });
    expect(refused).toEqual(["aws_access_key"]);
    // Nothing reached the inner store: the entry goes first, so a refused
    // entry leaves no placeholder README behind (spec §8.3 "no file").
    expect(fake.saves).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The doc-store contract's `remove` case
// ---------------------------------------------------------------------------

describe("doc-store contract: remove slice", () => {
  const removeCase = docStoreContractCases().find((c) => c.name.startsWith("remove (when implemented)"));

  it("exists in the write slice", () => {
    expect(removeCase?.slice).toBe("write");
  });

  it("passes against a store that implements remove", async () => {
    await removeCase!.run(async () => ({ store: makeFakeStore({ withRemove: true }).store, principal: PRINCIPAL }));
  });

  it("passes vacuously against a store without remove", async () => {
    await removeCase!.run(async () => ({ store: makeFakeStore().store, principal: PRINCIPAL }));
  });

  it("fails a store whose remove rewrites history", async () => {
    const fake = makeFakeStore({ withRemove: true });
    const broken = {
      ...fake.store,
      history: async () => ({ ok: true as const, value: { items: [], hasMore: false, nextCursor: null } }),
    };
    await expect(removeCase!.run(async () => ({ store: broken, principal: PRINCIPAL }))).rejects.toThrow(
      /history must still list the create/
    );
  });
});
