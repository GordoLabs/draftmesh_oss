import { describe, expect, it, vi } from "vitest";
import type { CliToolClient } from "../src/cli/tool-call.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { formatVerbHelp, parseVerbInvocation, runCliVerb } from "../src/cli/verbs.js";
import type { RunVerbSeams } from "../src/cli/verbs.js";

function outputHarness(result: CallToolResult) {
  const callTool = vi.fn<CliToolClient["callTool"]>(async () => result);
  const client: CliToolClient = {
    callTool, close: vi.fn(async () => {}),
  };
  const log = vi.fn();
  const warn = vi.fn();
  const write = vi.fn();
  const connect = vi.fn(async () => client);
  const seams: RunVerbSeams = {
    env: { DRAFTMESH_WS: "ws-1" }, cwd: "/tmp", stateDir: "/tmp/unused-cli-state", agentName: "test",
    realpath: async (value) => value, writeFile: vi.fn(async () => {}),
    readFile: vi.fn(async () => ""), readStdin: async () => "", now: () => new Date(),
    connect, log, warn, write,
  };
  return { seams, callTool, log, warn, write, connect };
}

describe("doc read --raw (#1000)", () => {
  // Markers, CRLF, a surrogate pair and no trailing newline: every byte must survive.
  const doc =
    '# Title\r\n\nPara with "quotes" and \\ and 😀.\n' +
    '<!-- @draftmesh{"type":"comment","id":"c-1","anchor":"Para","status":"open"} -->\nEnd';
  const readResult = (extra: Record<string, unknown> = {}): CallToolResult => {
    const value = { encoding: "text", path: "a.md", content: doc, markers: [], versionId: "v-9", ...extra };
    return { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value };
  };

  it("writes the document bytes exactly, with nothing else on stdout and the versionId on stderr", async () => {
    const h = outputHarness(readResult());
    expect(await runCliVerb(["doc", "read", "a.md", "--raw"], h.seams)).toEqual({ exitCode: 0 });
    expect(h.callTool).toHaveBeenCalledExactlyOnceWith("read_doc", { workspaceId: "ws-1", path: "a.md" });
    expect(h.write).toHaveBeenCalledTimes(1);
    const written = h.write.mock.calls[0]![0] as string;
    expect(Buffer.from(written, "utf8").equals(Buffer.from(doc, "utf8"))).toBe(true);
    expect(h.log).not.toHaveBeenCalled();
    expect(h.warn.mock.calls.map((call) => call[0])).toEqual(["versionId: v-9"]);
  });

  it("passes --section and --offset/--limit through and reports a page's nextOffset on stderr", async () => {
    const h = outputHarness(readResult({ nextOffset: 40 }));
    expect(await runCliVerb(["doc", "read", "a.md", "--raw", "--offset", "0", "--limit", "40"], h.seams)).toEqual({ exitCode: 0 });
    expect(h.callTool).toHaveBeenCalledWith("read_doc", { workspaceId: "ws-1", path: "a.md", offset: 0, limit: 40 });
    expect(h.warn.mock.calls.map((call) => call[0])).toEqual(["versionId: v-9", "nextOffset: 40"]);
    const section = outputHarness(readResult());
    expect(await runCliVerb(["doc", "read", "a.md", "--section", "intro", "--raw"], section.seams)).toEqual({ exitCode: 0 });
    expect(section.callTool).toHaveBeenCalledWith("read_doc", { workspaceId: "ws-1", path: "a.md", section: "intro" });
  });

  it("applies --max-chars to the raw text in code points and reports the cut on stderr", async () => {
    const h = outputHarness(readResult({ content: "ab😀cd" }));
    expect(await runCliVerb(["doc", "read", "a.md", "--raw", "--max-chars", "3"], h.seams)).toEqual({ exitCode: 0 });
    expect(h.write).toHaveBeenCalledExactlyOnceWith("ab😀");
    expect(h.warn.mock.calls.map((call) => call[0])).toEqual(["versionId: v-9", "truncated: 8 bytes total"]);
  });

  it.each([
    [["--json"]],
    [["--json", "--fields", "content"]],
    [["--out", "/tmp/x.md"]],
  ])("refuses --raw with %j before connecting", async (extra) => {
    const h = outputHarness(readResult());
    expect(await runCliVerb(["doc", "read", "a.md", "--raw", ...extra], h.seams)).toEqual({ exitCode: 2 });
    expect(h.connect).not.toHaveBeenCalled();
    expect(h.write).not.toHaveBeenCalled();
  });

  it("refuses a binary document instead of dumping it", async () => {
    const value = { encoding: "binary", path: "a.pdf", size: 3, versionId: "v-9" };
    const h = outputHarness({ content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value });
    expect(await runCliVerb(["doc", "read", "a.pdf", "--raw"], h.seams)).toEqual({ exitCode: 1 });
    expect(h.write).not.toHaveBeenCalled();
    expect(h.warn.mock.calls[0]![0]).toContain("binary");
  });

  it("keeps the plain default unchanged and documents --raw", async () => {
    const h = outputHarness(readResult());
    await runCliVerb(["doc", "read", "a.md"], h.seams);
    expect(JSON.parse(h.log.mock.calls[0]![0] as string)).toMatchObject({ content: doc, versionId: "v-9" });
    expect(h.write).not.toHaveBeenCalled();
    expect(formatVerbHelp(["doc", "read", "--help"])).toContain("--raw");
  });
});

describe("CLI output controls", () => {
  it("projects nested fields from structured results before bounding output", async () => {
    const h = outputHarness({
      content: [{ type: "text", text: "fallback" }],
      structuredContent: { versionId: "v1", section: { start: 12, end: 30 }, content: "x".repeat(500) },
    });
    expect(await runCliVerb(["--fields", "versionId,section.start", "doc", "read", "a.md", "--json", "--max-chars=60"], h.seams)).toEqual({ exitCode: 0 });
    expect(JSON.parse(h.log.mock.calls[0]![0] as string)).toEqual({ versionId: "v1", section: { start: 12 } });
    expect(h.callTool).toHaveBeenCalledWith("read_doc", { workspaceId: "ws-1", path: "a.md" });
  });

  it("projects arrays per item, omits missing fields, and lets parent selections win", async () => {
    const value = { docs: [{ path: "a.md", title: "A" }, { title: "B" }], section: { start: 1, end: 2 } };
    const h = outputHarness({ content: [{ type: "text", text: JSON.stringify(value) }] });
    await runCliVerb(["doc", "list", "--json", "--fields=docs.path,missing,section.start", "--fields", "section"], h.seams);
    expect(JSON.parse(h.log.mock.calls[0]![0] as string)).toEqual({ docs: [{ path: "a.md" }, {}], section: { start: 1, end: 2 } });
  });

  it("does not traverse inherited properties or mutate prototypes", async () => {
    const value = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}}}') as Record<string, unknown>;
    const h = outputHarness({ content: [], structuredContent: value });
    await runCliVerb(["doc", "list", "--json", "--fields", "__proto__.polluted,constructor.prototype.polluted,toString"], h.seams);
    expect(JSON.parse(h.log.mock.calls[0]![0] as string)).toEqual(value);
    expect(Object.hasOwn(Object.prototype, "polluted")).toBe(false);
  });

  it.each([
    ["--fields", "content"],
    ["--json", "--fields", "content,,versionId"],
    ["--json", "--fields", "section..start"],
    ["--json", "--fields", "docs.0.path"],
    ["--max-chars", "0"],
    ["--max-chars", "1.5"],
    ["--max-chars", "9007199254740992"],
  ])("rejects invalid output flags before connecting: %j", async (...flags) => {
    const h = outputHarness({ content: [] });
    expect(await runCliVerb(["doc", "list", ...flags], h.seams)).toEqual({ exitCode: 2 });
    expect(h.connect).not.toHaveBeenCalled();
  });

  it("bounds Unicode code points and reports original UTF-8 bytes", async () => {
    const h = outputHarness({ content: [{ type: "text", text: "é😀終!" }] });
    await runCliVerb(["doc", "list", "--max-chars", "2"], h.seams);
    expect(h.log).toHaveBeenCalledWith("é😀\n… [truncated; 10 bytes total]");
  });

  it.each([3, 4])("leaves complete Unicode output unchanged at a bound of %s", async (limit) => {
    const h = outputHarness({ content: [{ type: "text", text: "é😀終" }] });
    await runCliVerb(["doc", "list", "--max-chars", String(limit)], h.seams);
    expect(h.log).toHaveBeenCalledWith("é😀終");
  });

  it("preserves valid JSON with a truncation envelope after projection", async () => {
    const h = outputHarness({ content: [{ type: "text", text: '{"content":"é😀終!","ignored":"long"}' }] });
    await runCliVerb(["doc", "read", "a.md", "--json", "--fields", "content", "--max-chars", "14"], h.seams);
    const serialized = JSON.stringify({ content: "é😀終!" });
    expect(JSON.parse(h.log.mock.calls[0]![0] as string)).toEqual({
      truncated: true, originalBytes: Buffer.byteLength(serialized), preview: '{"content":"é😀',
    });
  });

  it.each([
    ["accepted", "Accepted"],
    ["rejected", "Rejected"],
  ])("prints a bounded %s suggestion decision as one line", async (decision, label) => {
    const value = {
      versionId: "v2",
      contentHash: "sha256:abc",
      decision,
      markerId: "s-01ABC",
      uiUrl: "http://127.0.0.1:63177/?openWs=ws-1&doc=a.md",
    };
    const h = outputHarness({ content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value });
    expect(await runCliVerb([
      "decide", "a.md", "s-01ABC", decision === "accepted" ? "accept" : "reject",
      "--base-version-id", "v1", "--include-content", "false",
    ], h.seams)).toEqual({ exitCode: 0 });
    expect(h.callTool).toHaveBeenCalledWith("decide_suggestion", {
      workspaceId: "ws-1",
      path: "a.md",
      markerId: "s-01ABC",
      action: decision === "accepted" ? "accept" : "reject",
      baseVersionId: "v1",
      includeContent: false,
    });
    expect(h.log).toHaveBeenCalledWith(`${label} s-01ABC at version v2.`);
  });

  it("passes the bounded suggestion decision through unchanged with --json", async () => {
    const value = {
      versionId: "v2",
      contentHash: "sha256:abc",
      decision: "accepted",
      markerId: "s-01ABC",
    };
    const h = outputHarness({ content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value });
    await runCliVerb([
      "decide", "a.md", "s-01ABC", "accept", "--base-version-id", "v1",
      "--include-content", "false", "--json",
    ], h.seams);
    expect(JSON.parse(h.log.mock.calls[0]![0] as string)).toEqual(value);
  });

  it("documents the bounded decision flag's explicit boolean value", () => {
    const help = formatVerbHelp(["decide", "--help"]);
    expect(help).toContain("--include-content <true|false>");
    expect(help).toContain("Default true; false omits content.");
  });

  it("preserves the full decision result's existing plain output", async () => {
    const value = {
      versionId: "v2",
      content: "# Updated\n",
      contentHash: "sha256:abc",
      decision: "accepted",
      markerId: "s-01ABC",
    };
    const serialized = JSON.stringify(value);
    const h = outputHarness({ content: [{ type: "text", text: serialized }], structuredContent: value });
    await runCliVerb(["decide", "a.md", "s-01ABC", "accept", "--base-version-id", "v1"], h.seams);
    expect(h.log).toHaveBeenCalledWith(serialized);
  });

  it.each([["plain text", "plain text"], ["null", null]])("emits valid JSON for text %s", async (text, expected) => {
    const h = outputHarness({ content: [{ type: "text", text: text as string }] });
    await runCliVerb(["doc", "list", "--json"], h.seams);
    expect(JSON.parse(h.log.mock.calls[0]![0] as string)).toEqual(expected);
  });

  it("keeps errors complete and unprojected", async () => {
    const error = { error: "not_found", message: "The document was not found." };
    const h = outputHarness({ isError: true, content: [{ type: "text", text: JSON.stringify(error) }] });
    expect(await runCliVerb(["doc", "read", "a.md", "--json", "--fields", "content", "--max-chars", "1"], h.seams)).toEqual({ exitCode: 1 });
    expect(h.log).not.toHaveBeenCalled();
    expect(JSON.parse(h.warn.mock.calls[0]![0] as string)).toEqual(error);
  });

  it("requires a structured workspace map for projection", async () => {
    const h = outputHarness({ content: [] });
    expect(await runCliVerb(["ws", "map", "--json", "--fields", "root"], h.seams)).toEqual({ exitCode: 2 });
    expect(h.connect).not.toHaveBeenCalled();
    const parsed = await parseVerbInvocation(["ws", "map", "a.md", "--format", "json", "--json", "--fields", "document.headings"]);
    expect(parsed.ok).toBe(true);
  });

  it("forwards section slugs without a second map read and documents output controls", async () => {
    const h = outputHarness({ content: [{ type: "text", text: '{"content":"## Intro"}' }] });
    await runCliVerb(["doc", "read", "a.md", "--section", "intro"], h.seams);
    expect(h.callTool).toHaveBeenCalledExactlyOnceWith("read_doc", { workspaceId: "ws-1", path: "a.md", section: "intro" });
    const help = formatVerbHelp(["--fields", "content", "doc", "read", "--help"]);
    expect(help).toContain("--section");
    expect(help).toContain("--fields <paths>");
    expect(help).toContain("--max-chars <count>");
  });
});

describe("CLI verb projection", () => {
  // #1407: `task` and `diagnostic` went with the local CLI (no hosted door).
  it.each(["ws", "doc", "marker"])(
    "renders %s group help without connecting",
    async (group) => {
      const h = outputHarness({ content: [] });
      expect(await runCliVerb([group, "--help"], h.seams)).toEqual({ exitCode: 0 });
      expect(h.log.mock.calls[0]![0]).toContain(`Usage: draftmesh ${group} <command>`);
      expect(h.connect).not.toHaveBeenCalled();
    }
  );

  it.each(["ws", "doc", "marker"])(
    "renders bare %s as the same group help without connecting (#673)",
    async (group) => {
      const bare = outputHarness({ content: [] });
      const explicit = outputHarness({ content: [] });

      expect(await runCliVerb([group], bare.seams)).toEqual({ exitCode: 0 });
      expect(await runCliVerb([group, "--help"], explicit.seams)).toEqual({ exitCode: 0 });
      expect(bare.log.mock.calls[0]![0]).toBe(explicit.log.mock.calls[0]![0]);
      expect(bare.connect).not.toHaveBeenCalled();
    }
  );

  it("keeps an unknown group verb on the usage-error path (#673)", async () => {
    const h = outputHarness({ content: [] });

    expect(await runCliVerb(["doc", "frobnicate"], h.seams)).toEqual({ exitCode: 2 });
    expect(h.warn).toHaveBeenCalledWith("Unknown DraftMesh CLI command.");
    expect(h.log).not.toHaveBeenCalled();
    expect(h.connect).not.toHaveBeenCalled();
  });

  it("renders registry-derived command help without connecting", async () => {
    const help = formatVerbHelp(["doc", "suggest", "--help"]);
    expect(help).toContain("Usage: draftmesh doc suggest <path>");
    expect(help).toContain("--from <scratch-file>");
    expect(help).toContain("--dry-run");
    expect(help).toContain("Suggest edit");
  });

  it("renders document history for people unless JSON was requested", async () => {
    const result = {
      content: [{ type: "text" as const, text: "fallback" }],
      structuredContent: {
        items: [
          { versionId: "v2", when: "just now", whatChanged: "Edited intro", principal: "Maya" },
          { versionId: "v1", when: "yesterday", whatChanged: "Created document", principal: "Sam" },
        ],
        hasMore: true,
        nextCursor: "older-2",
      },
    };
    const human = outputHarness(result);
    await runCliVerb(["doc", "history", "a.md"], human.seams);
    expect(human.log.mock.calls[0]![0]).toBe(
      "v2 · just now · Maya\n  Edited intro\nv1 · yesterday · Sam\n  Created document\nMore versions are available. Continue with --cursor older-2"
    );

    const machine = outputHarness(result);
    await runCliVerb(["doc", "history", "a.md", "--json"], machine.seams);
    expect(JSON.parse(machine.log.mock.calls[0]![0] as string)).toEqual(result.structuredContent);

    const bounded = outputHarness(result);
    await runCliVerb(["doc", "history", "a.md", "--max-chars", "2"], bounded.seams);
    expect(bounded.log.mock.calls[0]![0]).toMatch(/^v2\n… \[truncated; \d+ bytes total\]$/);
  });

  it("#1171: indents a reject's reason and rejected wording under its row", async () => {
    const result = {
      content: [{ type: "text" as const, text: "fallback" }],
      structuredContent: {
        items: [
          {
            versionId: "v3",
            when: "just now",
            whatChanged: "Rejected a suggestion from Aria on §Plan",
            principal: "Dana",
            suggestionDecision: {
              action: "reject",
              markerId: "s-1",
              reason: 'Out of scope for "v1"',
              suggestion: { op: "replace", quote: "ship by Q3", replacement: "ship by Q4" },
            },
          },
          {
            versionId: "v2",
            when: "today",
            whatChanged: "Rejected a suggestion on §Plan",
            principal: "Dana",
            suggestionDecision: {
              action: "reject",
              markerId: "s-2",
              suggestion: { op: "delete", quote: "line one\nline two" },
            },
          },
          {
            versionId: "v1",
            when: "yesterday",
            whatChanged: "Rejected a suggestion on §Plan",
            principal: "Dana",
            suggestionDecision: {
              action: "reject",
              markerId: "s-3",
              suggestion: { op: "insert", quote: "Intro.", replacement: "More." },
            },
          },
        ],
      },
    };
    const h = outputHarness(result);
    await runCliVerb(["doc", "history", "a.md"], h.seams);
    expect(h.log.mock.calls[0]![0]).toBe(
      [
        "v3 · just now · Dana",
        "  Rejected a suggestion from Aria on §Plan",
        '  Reason: "Out of scope for \\"v1\\""',
        '  Rejected wording: "ship by Q3" → "ship by Q4"',
        "v2 · today · Dana",
        "  Rejected a suggestion on §Plan",
        '  Rejected wording: delete "line one\\nline two"',
        "v1 · yesterday · Dana",
        "  Rejected a suggestion on §Plan",
        '  Rejected wording: insert "More." after "Intro."',
      ].join("\n")
    );
  });

  it("#1171: truncates long decision values visibly; host-shortened wording is marked too", async () => {
    const h = outputHarness({
      content: [{ type: "text" as const, text: "fallback" }],
      structuredContent: {
        items: [
          {
            versionId: "v2",
            when: "now",
            whatChanged: "Rejected a suggestion on §A",
            principal: "Dana",
            suggestionDecision: {
              action: "reject",
              markerId: "s-1",
              reason: "r".repeat(400),
              suggestion: { op: "replace", quote: "q".repeat(200), replacement: "short" },
            },
          },
          {
            versionId: "v1",
            when: "then",
            whatChanged: "Rejected a suggestion on §A",
            principal: "Dana",
            suggestionDecision: {
              action: "reject",
              markerId: "s-2",
              suggestion: { op: "replace", quote: "a", replacement: "b", truncated: true },
            },
          },
        ],
      },
    });
    await runCliVerb(["doc", "history", "a.md"], h.seams);
    const out = String(h.log.mock.calls[0]![0]);
    const lines = out.split("\n");
    expect(lines[2]).toBe(`  Reason: "${"r".repeat(300)}…" [truncated]`);
    expect(lines[3]).toBe(`  Rejected wording: "${"q".repeat(120)}…" → "short" [truncated]`);
    expect(lines[6]).toBe('  Rejected wording: "a" → "b" [truncated]');
  });

  it("#1171: escapes terminal controls JSON leaves raw (C1, line separators, bidi) in decision values", async () => {
    const h = outputHarness({
      content: [{ type: "text" as const, text: "fallback" }],
      structuredContent: {
        items: [
          {
            versionId: "v1",
            when: "now",
            whatChanged: "Rejected a suggestion on §A",
            principal: "Dana",
            suggestionDecision: {
              action: "reject",
              markerId: "s-1",
              reason: "a\u202eb\u009bc\u2028d\u2066e\u007ff",
              suggestion: { op: "replace", quote: "q\u202e", replacement: "r" },
            },
          },
        ],
      },
    });
    await runCliVerb(["doc", "history", "a.md"], h.seams);
    const out = String(h.log.mock.calls[0]![0]);
    expect(out).not.toMatch(/[\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/);
    const lines = out.split("\n");
    expect(lines[2]).toBe('  Reason: "a\\u202eb\\u009bc\\u2028d\\u2066e\\u007ff"');
    expect(lines[3]).toBe('  Rejected wording: "q\\u202e" → "r"');
  });

  it("#1171: accept decisions and items without the field print exactly as before", async () => {
    const items = [
      { versionId: "v3", when: "now", whatChanged: "Accepted a suggestion from Aria on §A", principal: "Dana" },
      { versionId: "v2", when: "then", whatChanged: "Edited intro", principal: "Maya" },
    ];
    const plain = outputHarness({
      content: [{ type: "text" as const, text: "fallback" }],
      structuredContent: { items },
    });
    await runCliVerb(["doc", "history", "a.md"], plain.seams);

    const withDecision = outputHarness({
      content: [{ type: "text" as const, text: "fallback" }],
      structuredContent: {
        items: [
          {
            ...items[0],
            suggestionDecision: {
              action: "accept",
              markerId: "s-1",
              suggestion: { op: "replace", quote: "ship by Q3", replacement: "ship by Q4" },
            },
          },
          { ...items[1], suggestionDecision: "not an object" },
        ],
      },
    });
    await runCliVerb(["doc", "history", "a.md"], withDecision.seams);
    expect(withDecision.log.mock.calls[0]![0]).toBe(plain.log.mock.calls[0]![0]);
    expect(plain.log.mock.calls[0]![0]).toBe(
      "v3 · now · Dana\n  Accepted a suggestion from Aria on §A\nv2 · then · Maya\n  Edited intro"
    );
  });

  it("#740 D1/D10: doc history leads with vN, or on vN for an annotation; --json keeps versionId", async () => {
    const result = {
      content: [{ type: "text" as const, text: "fallback" }],
      structuredContent: {
        items: [
          { versionId: "c19", when: "now", whatChanged: "Signed off on a.md", principal: "Kenji", versionOrdinal: 18, textChange: false },
          { versionId: "c18", when: "then", whatChanged: "Edited a.md", principal: "Grace", versionOrdinal: 18, textChange: true },
          { versionId: "c17", when: "earlier", whatChanged: "Commented on a.md", principal: "Raj", versionOrdinal: 17, textChange: false },
        ],
      },
    };
    const human = outputHarness(result);
    await runCliVerb(["doc", "history", "a.md"], human.seams);
    const out = human.log.mock.calls[0]![0] as string;
    expect(out.split("\n").filter((line) => !line.startsWith("  "))).toEqual([
      // The sign-off and the edit it signed carry one number.
      "on v18 · now · Kenji",
      "v18 · then · Grace",
      "on v17 · earlier · Raj",
    ]);
    expect(out).not.toContain("c18");

    const machine = outputHarness(result);
    await runCliVerb(["doc", "history", "a.md", "--json"], machine.seams);
    expect(JSON.parse(machine.log.mock.calls[0]![0] as string)).toEqual(result.structuredContent);
  });

  it("#740 D10: a line the host could not number keeps its versionId", async () => {
    const h = outputHarness({
      content: [{ type: "text" as const, text: "fallback" }],
      structuredContent: {
        items: [
          { versionId: "c2", when: "now", whatChanged: "Commented on a.md", principal: "Raj", textChange: false },
          { versionId: "c1", when: "then", whatChanged: "Edited a.md", principal: "Grace", textChange: true },
        ],
      },
    });
    await runCliVerb(["doc", "history", "a.md"], h.seams);
    expect(h.log.mock.calls[0]![0]).toBe("c2 · now · Raj\n  Commented on a.md\nc1 · then · Grace\n  Edited a.md");
  });

  it("does not call a budget-truncated empty history complete", async () => {
    const h = outputHarness({
      content: [{ type: "text", text: JSON.stringify({
        items: [], hasMore: false, nextCursor: "scan-3000", searchTruncated: true,
      }) }],
    });
    await runCliVerb(["doc", "history", "a.md"], h.seams);
    expect(h.log.mock.calls[0]![0]).toBe(
      "No versions found in this scan.\nHistory scan stopped before reaching the end. Continue with --cursor scan-3000"
    );
  });

  it("#596: ends a list the Free history window cut short with one plain line", async () => {
    const h = outputHarness({
      content: [{ type: "text" as const, text: "fallback" }],
      structuredContent: {
        items: [
          { versionId: "c3", when: "now", whatChanged: "Edited a.md", principal: "Maya", textChange: true, versionOrdinal: 3 },
          { versionId: "c2", when: "last week", whatChanged: "Edited a.md", principal: "Maya", textChange: true, versionOrdinal: 2 },
        ],
        hasMore: false,
        nextCursor: null,
        historyWindowStart: "2026-08-14T00:00:00.000Z",
      },
    });
    await runCliVerb(["doc", "history", "a.md"], h.seams);
    expect(h.log.mock.calls[0]![0]).toBe(
      "v3 · now · Maya\n  Edited a.md\nv2 · last week · Maya\n  Edited a.md\nOlder versions are outside the Free plan's 90-day history."
    );

    // A --cursor page whose every match is older than the window comes back
    // empty: that is not "No saved versions".
    const empty = outputHarness({
      content: [{ type: "text" as const, text: "fallback" }],
      structuredContent: { items: [], hasMore: false, nextCursor: null, historyWindowStart: "2026-08-14T00:00:00.000Z" },
    });
    await runCliVerb(["doc", "history", "a.md", "--cursor", "c2"], empty.seams);
    expect(empty.log.mock.calls[0]![0]).toBe("Older versions are outside the Free plan's 90-day history.");
  });
  it("describes semantic search as the MCP door does, with no local runtime install hint (#657, #1407)", () => {
    const help = formatVerbHelp(["doc", "search", "--help"]) ?? "";
    expect(help).not.toMatch(/not available on this server/i);
    expect(help).toContain("Search documents by name, text or meaning");
    expect(help).toContain("indexPartial");
    expect(help).toContain("semantic: meaning.");
    // #1407: there is no local semantic runtime to install any more.
    expect(help).not.toContain("draftmesh setup --semantic");
    // Every other surface-selected sentence speaks for the local door too.
    const map = formatVerbHelp(["ws", "map", "--help"]) ?? "";
    expect(map).not.toMatch(/not available on this server/i);
    expect(map).toContain("changedSince");
  });

  it("prints an error envelope's detail without its machine action in plain text (#639, #657, #674)", async () => {
    const plainError = async (envelope: Record<string, unknown>, argv: string[]) => {
      const h = outputHarness({ isError: true, content: [{ type: "text", text: JSON.stringify(envelope) }] });
      expect(await runCliVerb(argv, h.seams)).toEqual({ exitCode: 1 });
      return h.warn.mock.calls[0]![0] as string;
    };
    const unavailable = {
      code: "feature_unavailable",
      action: "feature_unavailable",
      message: "That isn't available in this copy of DraftMesh",
      retryable: false,
    };
    const search = ["doc", "search", "widget", "--mode", "semantic"];
    // A host's semantic-unavailable detail, verbatim (it was the retired embedder's constant).
    const SEMANTIC_RUNTIME_MISSING_DETAIL =
      "Semantic search is not available on this DraftMesh host right now; file-name and text " +
      "search work without it.";
    // The host's own detail: it names no command (#1533: hosted-only, the
    // reader has nothing to install) and never claims that a search ran, since
    // an explicit semantic request is refused outright.
    expect(await plainError({ ...unavailable, detail: SEMANTIC_RUNTIME_MISSING_DETAIL }, search)).toBe(
      `That isn't available in this copy of DraftMesh\n${SEMANTIC_RUNTIME_MISSING_DETAIL}`
    );
    expect(await plainError(unavailable, search)).toBe(
      "That isn't available in this copy of DraftMesh"
    );

    // Verbatim: a detail may open with a path, which must not be recased.
    const rejected = {
      code: "unsupported_format",
      action: "fix_request",
      message: "That request was rejected — sending it again unchanged won't help.",
      retryable: false,
      detail: "scripts/tool.py is a text document but its bytes are not valid UTF-8.",
    };
    expect(await plainError(rejected, ["doc", "read", "scripts/tool.py"])).toContain(
      "\nscripts/tool.py is a text document but its bytes are not valid UTF-8."
    );

    // Never a repeat: the MCP door already spelled this forbidden's reason
    // out in the message, and the detail only paraphrases it.
    const decide = {
      code: "forbidden",
      action: "forbidden",
      message:
        "You don't have access to do that. This DraftMesh runs on the person's own machine, and **Agents may accept and reject suggestions** is switched off for this workspace.",
      retryable: false,
      reason: "assistant_decide_not_enabled",
      detail: "Agents may not accept or reject suggestions in this workspace.",
    };
    const decideOutput = await plainError(decide, ["decide", "a.md", "m1", "accept", "--base-version-id", "v1"]);
    expect(decideOutput).toBe(
      "You don't have access to do that. This DraftMesh runs on the person's own machine, and \"Agents may accept and reject suggestions\" is switched off for this workspace."
    );
    expect(decideOutput).not.toContain("**");
    expect(decideOutput).not.toContain("reply_to_marker");
    expect(
      await plainError({ ...unavailable, message: `${unavailable.message}: semantic search is off`, detail: "semantic search is off" }, search)
    ).toBe("That isn't available in this copy of DraftMesh: semantic search is off");
  });

  it("renders local decide recovery as a CLI command while preserving the JSON envelope (#578, #674)", async () => {
    const error = {
      code: "forbidden",
      action: "forbidden",
      message:
        "You don't have access to do that. This DraftMesh runs on the person's own machine, and **Agents may accept and reject suggestions** is switched off for this workspace, so deciding here stays a human act. Reply on the suggestion with reply_to_marker instead, or ask the person to switch it on from a document's Agents panel.",
      retryable: false,
      reason: "assistant_decide_not_enabled",
      detail: "Agents may not accept or reject suggestions in this workspace.",
    };
    const argv = ["decide", "a.md", "m1", "accept", "--base-version-id", "v1"];
    const plain = outputHarness({ isError: true, content: [{ type: "text", text: JSON.stringify(error) }] });
    expect(await runCliVerb(argv, plain.seams)).toEqual({ exitCode: 1 });
    const output = plain.warn.mock.calls[0]![0] as string;
    expect(output).toContain('"Agents may accept and reject suggestions"');
    expect(output).toContain("`draftmesh marker reply`");
    expect(output).not.toContain("**");
    expect(output).not.toContain("reply_to_marker");
    expect(output).not.toContain("Next: forbidden");

    const json = outputHarness({ isError: true, content: [{ type: "text", text: JSON.stringify(error) }] });
    expect(await runCliVerb([...argv, "--json"], json.seams)).toEqual({ exitCode: 1 });
    expect(JSON.parse(json.warn.mock.calls[0]![0] as string)).toEqual(error);
  });

  it.each([
    ["precondition_failed", "repull_reapply"],
    ["base_required", "recover_base"],
  ])("translates %s save recovery into CLI commands in plain and JSON output", async (code, action) => {
    const error = {
      code, action, retryable: false,
      message: "This document changed since you loaded it. Recover by calling read_doc again with baseVersionId.",
    };
    for (const json of [false, true]) {
      const h = outputHarness({ isError: true, content: [{ type: "text", text: JSON.stringify(error) }] });
      expect(await runCliVerb([
        "doc", "save", "a.md", "--content-from", "/tmp/scratch.md", "--base-version-id", "v1",
        ...(json ? ["--json"] : []),
      ], h.seams)).toEqual({ exitCode: 1 });
      const emitted = h.warn.mock.calls[0]![0] as string;
      const message = json ? (JSON.parse(emitted) as { message: string }).message : emitted;
      // #1153: a NEW file, so following the advice never overwrites the edit.
      expect(message).toContain("draftmesh doc read <path> --out <new-scratch-file>");
      expect(message).toContain("draftmesh doc save <path> --from <new-scratch-file>");
      expect(message).not.toContain("read_doc");
      expect(message).not.toContain("baseVersionId");
    }
  });

  it.each([
    ["precondition_failed", "repull_reapply", "This document changed since you loaded it."],
    ["base_required", "recover_base", "A safe base is required to update this existing document."],
  ])("names no scratch file when %s answers an inline --content save (#1244)", async (code, action, head) => {
    const error = { code, action, retryable: false, message: "MCP wording." };
    const h = outputHarness({ isError: true, content: [{ type: "text", text: JSON.stringify(error) }] });
    expect(await runCliVerb(["doc", "save", "a.md", "--content", "# A\n"], h.seams)).toEqual({ exitCode: 1 });
    const message = h.warn.mock.calls[0]![0] as string;
    expect(message.startsWith(head)).toBe(true);
    expect(message).not.toContain("scratch");
    expect(message).toContain("draftmesh doc read <path>");
    expect(message).toContain("--base <versionId>");
    expect(message).not.toContain("read_doc");
  });

  it("#1586: help lists only what the hosted CLI can run, in its own verbs", () => {
    const ws = formatVerbHelp(["ws"]) ?? "";
    for (const refused of ["create", "link", "unlink", "relate", "unrelate"]) {
      expect(ws).not.toMatch(new RegExp(`^  ${refused} `, "m"));
    }
    expect(ws).toMatch(/^  list /m);
    expect(ws).toMatch(/^  export /m);
    const marker = formatVerbHelp(["marker"]) ?? "";
    // Phase 4: request_sign_off is allowed to a token, so the CLI offers it.
    expect(marker).toMatch(/^  sign-off /m);
    expect(marker).toMatch(/^  ask /m);

    const save = formatVerbHelp(["doc", "save", "--help"]) ?? "";
    for (const flag of ["--section", "--append", "--edits-json", "--chunk-json"]) expect(save).not.toContain(flag);
    expect(save).toContain("--content-from");
    expect(save).toContain("Send the complete document");

    // No MCP tool name in any offered verb's help; list_people (refused, #1192) is dropped.
    for (const argv of [["ws", "list"], ["ws", "map"], ["doc", "save"], ["doc", "read"], ["marker", "ask"], ["marker", "add"], ["doc", "suggest"]]) {
      const help = formatVerbHelp([...argv, "--help"]) ?? "";
      expect(help, argv.join(" ")).not.toMatch(/\b(list_workspaces|save_doc|list_people|ask_question|read_doc)\b/);
      expect(help, argv.join(" ")).toContain("attributes writes to the credential");
    }
    // A refused verb's own help says so, rather than offering it.
    expect(formatVerbHelp(["ws", "create", "--help"])).toContain("Not available to the DraftMesh CLI");
    expect(formatVerbHelp(["ws", "list", "--help"])).toContain('state "synced" and syncEnabled true: they are constant');
  });

  it("says doc save reports orphanedMarkers (#453)", () => {
    const help = formatVerbHelp(["doc", "save", "--help"]);
    expect(help).toContain(
      "orphanedMarkers lists open markers whose quoted text this save removed"
    );
    expect(help).toContain("reanchoredMarkers lists comments and questions moved to a table row this save rewrote");
    expect(help).toContain("With no recorded base, creates a new file; an existing file is refused, never overwritten.");
  });
  it("documents that --options repeats and what --anchor-json holds (#442)", () => {
    const help = formatVerbHelp(["marker", "ask", "--help"]) ?? "";
    expect(help).toContain("--options <options>");
    expect(help).toContain("Repeatable: pass the flag once per value (--options a --options b).");
    expect(help).toContain("Values are never split on commas.");
    expect(help).toContain('--anchor-json <anchor> (required)');
    expect(help).toContain('JSON: {"quote": string, "spliceByteOffset"?: number}');
  });

  it("keeps --options repeatable and never splits a value on commas (#442)", async () => {
    const parsed = await parseVerbInvocation([
      "marker",
      "ask",
      "docs/design.md",
      "--ws",
      "ws-1",
      "--anchor-json",
      '{"quote":"hello"}',
      "--prompt",
      "Q?",
      "--options",
      "x,y",
      "--options",
      "z",
    ]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.args["options"]).toEqual(["x,y", "z"]);
  });

  it.each([
    [["--include-content"], true],
    [["--include-content", "false"], false],
    [["--include-content=false"], false],
  ])("parses decide's generated boolean flag from %j", async (flag, expected) => {
    const parsed = await parseVerbInvocation([
      "decide", "notes/a.md", "s-01ABC", "accept", "--ws", "ws-1",
      "--base-version-id", "v1", ...flag,
    ]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.args["includeContent"]).toBe(expected);
  });

  it("does not consume a boolean-looking positional after another bare boolean flag", async () => {
    const parsed = await parseVerbInvocation(["doc", "save", "--preserve-markers", "false"]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.args["preserveMarkers"]).toBe(true);
    expect(parsed.value.args["path"]).toBe("false");
  });

  it("parses global flags and positional values", async () => {
    const parsed = await parseVerbInvocation([
      "--json",
      "doc",
      "read",
      "notes/a.md",
      "--ws",
      "ws-1",
    ]);
    expect(parsed).toEqual({
      ok: true,
      value: {
        toolName: "read_doc",
        args: { path: "notes/a.md", workspaceId: "ws-1" },
        global: { json: true, workspaceId: "ws-1" },
      },
    });
  });

  it("reads content-bearing values from a file seam", async () => {
    const parsed = await parseVerbInvocation(
      [
        "marker",
        "add",
        "notes/a.md",
        "--ws",
        "ws-1",
        "--text-from",
        "/tmp/comment.txt",
        "--anchor-json",
        '{"quote":"hello"}',
      ],
      { readFile: async () => "review note", readStdin: async () => "" }
    );
    expect(parsed).toEqual({
      ok: true,
      value: {
        toolName: "add_comment",
        args: {
          workspaceId: "ws-1",
          path: "notes/a.md",
          text: "review note",
          anchor: { quote: "hello" },
        },
        global: { json: false, workspaceId: "ws-1" },
        fromFile: ["text"],
      },
    });
  });

  it("reads a content-bearing value from stdin when the from flag uses a dash", async () => {
    const readFile = vi.fn(async () => "wrong source");
    const readStdin = vi.fn(async () => "piped review note");
    const parsed = await parseVerbInvocation(
      [
        "marker",
        "add",
        "notes/a.md",
        "--ws",
        "ws-1",
        "--text-from",
        "-",
        "--anchor-json",
        '{"quote":"hello"}',
      ],
      { readFile, readStdin }
    );

    expect(parsed).toEqual({
      ok: true,
      value: {
        toolName: "add_comment",
        args: {
          workspaceId: "ws-1",
          path: "notes/a.md",
          text: "piped review note",
          anchor: { quote: "hello" },
        },
        global: { json: false, workspaceId: "ws-1" },
        fromFile: ["text"],
      },
    });
    expect(readStdin).toHaveBeenCalledOnce();
    expect(readFile).not.toHaveBeenCalled();
  });

  it("calls the MCP tool with a resolved workspace", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const client: CliToolClient = {
      async callTool(name, args) {
        calls.push({ name, args });
        if (name === "list_workspaces") {
          return {
            content: [{ type: "text", text: JSON.stringify([{ ws: "ws-1", path: process.cwd() }]) }],
          };
        }
        return { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] };
      },
      close: vi.fn(async () => {}),
    };
    const logs: string[] = [];
    const outcome = await runCliVerb(["doc", "list"], {
      env: {},
      cwd: process.cwd(),
      stateDir: "/tmp/draftmesh-cli-verbs",
      agentName: "CLI test",
      realpath: async (value) => value,
      writeFile: async () => {},
      now: () => new Date("2026-09-19T00:00:00.000Z"),
      readFile: async () => "",
      readStdin: async () => "",
      connect: async () => client,
      log: (line) => logs.push(line),
      warn: vi.fn(),
    });
    expect(outcome.exitCode).toBe(0);
    expect(calls).toEqual([
      { name: "list_workspaces", args: {} },
      { name: "list_docs", args: { workspaceId: "ws-1" } },
    ]);
    expect(logs).toEqual([JSON.stringify({ ok: true })]);
    expect(client.close).toHaveBeenCalledOnce();
  });
});

describe("argument validation copy (#1182)", () => {
  it("names a missing positional instead of a bare \"Required\"", async () => {
    const h = outputHarness({ content: [{ type: "text", text: "{}" }] });
    expect(await runCliVerb(["doc", "search"], h.seams)).toEqual({ exitCode: 2 });
    expect(h.warn).toHaveBeenCalledWith("Missing <query>.");
    expect(h.callTool).not.toHaveBeenCalled();
  });

  it("names the inner field when a given JSON flag is incomplete, instead of calling the flag missing", async () => {
    const h = outputHarness({ content: [{ type: "text", text: "{}" }] });
    expect(await runCliVerb(
      ["doc", "suggest", "a.md", "--op", "replace", "--anchor-json", "{}", "--replacement", "x", "--base-version-id", "v1"],
      h.seams
    )).toEqual({ exitCode: 2 });
    expect(h.warn).toHaveBeenCalledWith("--anchor-json: quote: required");
  });
});

describe("outdated sign-offs on stderr (#741 D12)", () => {
  const outdated = [
    { name: "Grace Okafor", decision: "approved" },
    { name: "Kenji\u001b[31m Tanaka", decision: "approved" },
  ];
  const result = (value: Record<string, unknown>): CallToolResult => ({
    content: [{ type: "text", text: JSON.stringify(value) }],
    structuredContent: value,
  });

  it("doc save prints the sign-offs it put out of date", async () => {
    const h = outputHarness(result({ versionId: "v2", outdated }));
    expect(await runCliVerb(
      ["doc", "save", "a.md", "--content-from", "/tmp/scratch.md", "--base-version-id", "v1"],
      h.seams
    )).toEqual({ exitCode: 0 });
    expect(h.warn.mock.calls).toEqual([["This save put 2 sign-offs out of date: Grace Okafor, Kenji[31m Tanaka."]]);
  });

  it("an Accept says the same, and --json keeps stderr quiet", async () => {
    const value = { versionId: "v2", decision: "accepted", markerId: "s-1", outdated: outdated.slice(0, 1) };
    const h = outputHarness(result(value));
    await runCliVerb(["decide", "a.md", "s-1", "accept", "--base-version-id", "v1"], h.seams);
    expect(h.warn.mock.calls).toEqual([["Accepting put 1 sign-off out of date: Grace Okafor."]]);
    const quiet = outputHarness(result(value));
    await runCliVerb(["decide", "a.md", "s-1", "accept", "--base-version-id", "v1", "--json"], quiet.seams);
    expect(quiet.warn).not.toHaveBeenCalled();
  });

  it("a save that staled nobody prints nothing extra", async () => {
    const h = outputHarness(result({ versionId: "v2" }));
    await runCliVerb(["doc", "save", "a.md", "--content-from", "/tmp/scratch.md", "--base-version-id", "v1"], h.seams);
    expect(h.warn).not.toHaveBeenCalled();
  });
});

describe("CLI stderr names CLI verbs, not MCP tool names (#1210)", () => {
  // The shared MCP error copy is written for agents, so it names tools. The
  // CLI prints the same envelope to a person, who can only run verbs.
  const stale = {
    code: "precondition_failed",
    action: "repull_reapply",
    message:
      "This document changed since you loaded it. Recover by calling read_doc again for the current content and versionId, then retry.",
    retryable: false,
    detail: "Reply on it with `reply_to_marker` instead; read_doc_version shows the old text. Look up ids with list_people.",
  };
  const errorResult = (envelope: Record<string, unknown>): CallToolResult => ({
    isError: true,
    content: [{ type: "text", text: JSON.stringify(envelope) }],
  });
  const docResult = (): CallToolResult => {
    const doc = { encoding: "text", path: "a.md", content: "Alpha beta.\n", markers: [], versionId: "v1" };
    return { content: [{ type: "text", text: JSON.stringify(doc) }], structuredContent: doc };
  };
  const toolNames = /\b(read_doc|read_doc_version|reply_to_marker|list_people|list_workspaces)\b/;
  const stderr = (warn: ReturnType<typeof vi.fn>) => warn.mock.calls.map((call) => call[0] as string).join("\n");

  it("translates a refusal's message and detail into the commands a person can run", async () => {
    const h = outputHarness(errorResult(stale));
    expect(await runCliVerb(["doc", "history", "a.md"], h.seams)).toEqual({ exitCode: 1 });
    const output = stderr(h.warn);
    expect(output).not.toMatch(toolNames);
    expect(output).toContain("Recover by calling `draftmesh doc read` again");
    // Already-quoted names are not double-quoted; a longer name wins over its prefix.
    expect(output).toContain("Reply on it with `draftmesh marker reply` instead; `draftmesh doc version` shows");
    expect(output).toContain("Look up ids with `draftmesh people list`.");
  });

  it("keeps the --json envelope byte-for-byte", async () => {
    const h = outputHarness(errorResult(stale));
    await runCliVerb(["doc", "history", "a.md", "--json"], h.seams);
    expect(h.warn.mock.calls[0]![0]).toBe(JSON.stringify(stale));
  });

  it("doc read --out prints a refusal in CLI vocabulary, and --json keeps the envelope", async () => {
    const route = async (name: string): Promise<CallToolResult> =>
      name === "list_workspaces"
        ? { content: [{ type: "text", text: "[]" }] }
        : errorResult(stale);
    const h = outputHarness(errorResult(stale));
    h.callTool.mockImplementation(route);
    expect(await runCliVerb(["doc", "read", "a.md", "--out", "/tmp/elsewhere/a.md"], h.seams)).toEqual({ exitCode: 1 });
    const output = stderr(h.warn);
    expect(output).not.toMatch(toolNames);
    expect(output).not.toContain('"code"');
    expect(output).toContain("`draftmesh doc read`");

    const json = outputHarness(errorResult(stale));
    json.callTool.mockImplementation(route);
    await runCliVerb(["doc", "read", "a.md", "--out", "/tmp/elsewhere/a.md", "--json"], json.seams);
    expect(JSON.parse(json.warn.mock.calls.at(-1)![0] as string)).toEqual(stale);
  });

  it("doc suggest --from prints a read refusal and a hunk refusal in CLI vocabulary", async () => {
    const h = outputHarness(errorResult(stale));
    expect(await runCliVerb(["doc", "suggest", "a.md", "--from", "/tmp/edited.md"], h.seams)).toEqual({ exitCode: 1 });
    const readRefusal = stderr(h.warn);
    expect(readRefusal).not.toMatch(toolNames);
    expect(readRefusal).toContain("`draftmesh doc read`");

    const hunk = outputHarness(errorResult(stale));
    hunk.callTool.mockImplementation(async (name: string) => (name === "read_doc" ? docResult() : errorResult(stale)));
    (hunk.seams.readFile as ReturnType<typeof vi.fn>).mockResolvedValue("Alpha gamma.\n");
    expect(await runCliVerb(["doc", "suggest", "a.md", "--from", "/tmp/edited.md"], hunk.seams)).toEqual({ exitCode: 1 });
    const hunkRefusal = stderr(hunk.warn);
    expect(hunkRefusal).toContain("No suggestion was created.");
    expect(hunkRefusal).not.toMatch(toolNames);
  });

  it("never rewrites the person's own path or workspace that a not_found quotes back (#1248)", async () => {
    // The hosted client appends the caller's own arguments to a not_found
    // (nameWhatWasNotFound); a path spelled like a tool name stays as typed.
    const notFound = (path: string, ws: string) => ({
      code: "not_found",
      action: "not_found",
      message: `Not found: path ${path}, workspace ${ws}.`,
      retryable: false,
      detail: `Check ${path} with list_docs.`,
    });
    const cases: Array<[string, string]> = [
      ["api/save_doc.md", "W1"],
      ["tools/reply_to_marker/list_docs.md", "W1"],
      ["read_doc", "list_docs"],
    ];
    for (const [path, ws] of cases) {
      const h = outputHarness(errorResult(notFound(path, ws)));
      expect(await runCliVerb(["doc", "read", path, "--ws", ws], h.seams)).toEqual({ exitCode: 1 });
      const output = stderr(h.warn);
      expect(output).not.toContain('"code"');
      expect(output).toContain(`Not found: path ${path}, workspace ${ws}.`);
      expect(output).toContain(`Check ${path} with `);
      // The shared copy around them is still translated, unless the person's
      // own value is that very word.
      expect(output).toContain(ws === "list_docs" ? "with list_docs." : "with `draftmesh doc list`.");
    }

    // The --out and --from refusal printers quote the same values back.
    const missing = errorResult(notFound("api/save_doc.md", "W1"));
    const out = outputHarness(missing);
    out.callTool.mockImplementation(async (name: string) =>
      name === "list_workspaces" ? { content: [{ type: "text", text: "[]" }] } : missing
    );
    expect(await runCliVerb(["doc", "read", "api/save_doc.md", "--ws", "W1", "--out", "/tmp/elsewhere/save_doc.md"], out.seams))
      .toEqual({ exitCode: 1 });
    expect(stderr(out.warn)).toContain("Not found: path api/save_doc.md, workspace W1.");

    const suggest = outputHarness(missing);
    expect(await runCliVerb(["doc", "suggest", "api/save_doc.md", "--ws", "W1", "--from", "/tmp/edited.md"], suggest.seams))
      .toEqual({ exitCode: 1 });
    expect(stderr(suggest.warn)).toContain("Not found: path api/save_doc.md, workspace W1.");
  });

  it("names a CLI verb in the unresolved-mentions note", async () => {
    const written = {
      versionId: "v2",
      marker: { id: "s-1" },
      unresolvedMentions: [{ name: "Grace" }],
      unresolvedMentionsNote: "Look up their principalId with list_people where available.",
    };
    const h = outputHarness(errorResult(stale));
    h.callTool.mockImplementation(async (name: string) =>
      name === "read_doc"
        ? docResult()
        : { content: [{ type: "text", text: JSON.stringify(written) }], structuredContent: written }
    );
    (h.seams.readFile as ReturnType<typeof vi.fn>).mockResolvedValue("Alpha gamma.\n");
    await runCliVerb(["doc", "suggest", "a.md", "--from", "/tmp/edited.md"], h.seams);
    const output = stderr(h.warn);
    expect(output).toContain("Not notified: Grace.");
    expect(output).toContain("`draftmesh people list`");
    expect(output).not.toMatch(toolNames);
  });
});
