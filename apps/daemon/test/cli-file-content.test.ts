import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { CliToolClient } from "../src/cli/tool-call.js";
import {
  buildSuggestionHunks,
  createReadLedger,
  formatDryRunHunks,
} from "../src/cli/file-content.js";
import { runCliVerb } from "../src/cli/verbs.js";
import { computeAddMarker } from "@draftmesh/engine/docs/marker-ops";
import type { AuthorStamp } from "@draftmesh/engine/docs/author-stamp";
import type { AddMarkerBody } from "@draftmesh/engine/docs/doc-store";
import { exactQuoteOccurrences, planAddMarkerRebase } from "@draftmesh/engine/docs/stale-rebase";

// chmod cannot make a directory unwritable for root, and on Windows it is a
// no-op entirely — the read-only cases below would pass without testing
// anything, or fail outright. Skip instead.
const NO_READONLY_DIRS =
  process.platform === "win32" || (typeof process.getuid === "function" && process.getuid() === 0);
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }))
  );
});

function json(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

function client(
  handler: (name: string, args: Record<string, unknown>) => Promise<CallToolResult>
): CliToolClient {
  return {
    callTool: handler,
    close: vi.fn(async () => {}),
  };
}

describe("file-backed CLI content", () => {
  it.each([
    ["doc", "read", "a.md", "--out", "/tmp/scratch.md", "--max-chars", "5"],
    ["doc", "read", "a.md", "--out", "/tmp/scratch.md", "--json", "--fields", "content"],
    ["doc", "read", "a.md", "--out", "/tmp/scratch.md", "--section", "intro"],
    ["doc", "read", "a.md", "--out", "/tmp/scratch.md", "--limit", "10"],
    ["doc", "read", "a.md", "--out", "/tmp/scratch.md", "--offset", "5"],
    ["doc", "read", "a.md", "--offset=0", "--limit=10", "--out=/tmp/scratch.md"],
    ["doc", "suggest", "a.md", "--from", "/tmp/scratch.md", "--json"],
    ["doc", "suggest", "a.md", "--from", "/tmp/scratch.md", "--dry-run", "--max-chars", "5"],
  ])("rejects incompatible output controls before connecting or touching files: %j", async (...argv) => {
    const connect = vi.fn(async () => client(async () => json({})));
    const readFile = vi.fn(async () => "");
    const writeFile = vi.fn(async () => {});
    expect(await runCliVerb(argv, {
      env: { DRAFTMESH_WS: "ws-1" }, cwd: "/tmp", stateDir: "/tmp/unused-cli-state", agentName: "test",
      realpath: async (value) => value, readFile, writeFile, readStdin: async () => "",
      now: () => new Date(), connect, log: vi.fn(), warn: vi.fn(),
    })).toEqual({ exitCode: 2 });
    expect(connect).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
  });

  it("builds separate uniquely anchored suggestions", () => {
    const hunks = buildSuggestionHunks(
      "alpha\nkeep one\nbeta\nkeep two\ngamma",
      "ALPHA\nkeep one\nbeta\nkeep two\nGAMMA"
    );
    expect(hunks).toHaveLength(2);
    expect(hunks[0]).toMatchObject({ quote: "alpha\n", replacement: "ALPHA\n", originalLine: 1 });
    expect(hunks[1]).toMatchObject({ quote: "gamma", replacement: "GAMMA", originalLine: 5 });
    expect(formatDryRunHunks(hunks)).toContain("Hunk 2");
  });

  it("widens an insertion to a non-empty unique anchor", () => {
    const [hunk] = buildSuggestionHunks("alpha\nomega", "alpha\ninserted\nomega");
    expect(hunk?.quote.length).toBeGreaterThan(0);
    expect(hunk?.replacement).toContain("inserted");
  });

  it("includes the line delimiter in deletion suggestions", () => {
    expect(buildSuggestionHunks("A\nB\nC", "A\nC")).toEqual([
      expect.objectContaining({ quote: "B\n", replacement: "" }),
    ]);
    expect(buildSuggestionHunks("A\nB", "A")).toEqual([
      expect.objectContaining({ quote: "A\nB", replacement: "A" }),
    ]);
  });

  it("merges expanded overlapping anchors in repetitive text", () => {
    expect(buildSuggestionHunks("A\nA\nA\nA", "B\nA\nA\nB")).toEqual([
      expect.objectContaining({ quote: "A\nA\nA\nA", replacement: "B\nA\nA\nB" }),
    ]);
  });

  it("refuses any hunk that carries a DraftMesh marker line", () => {
    expect(() =>
      buildSuggestionHunks(
        "alpha\n<!-- @draftmesh{\"type\":\"comment\"} -->\nomega",
        "alpha\nchanged marker\nomega"
      )
    ).toThrow("marker line");
  });

  it("round-trips marker bytes to --out and records the version ledger", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "draftmesh-cli-file-"));
    temporaryDirectories.push(root);
    const stateDir = path.join(root, "state");
    const workspace = path.join(root, "workspace");
    const scratch = path.join(root, "scratch.md");
    await fs.mkdir(workspace);
    const content = "Hello\n<!-- @draftmesh{\"type\":\"comment\"} -->\n";
    const calls: string[] = [];
    const fake = client(async (name) => {
      calls.push(name);
      if (name === "list_workspaces") return json([{ ws: "ws-1", path: workspace }]);
      if (name === "read_doc") return json({ content, versionId: "v1", uiUrl: "http://ui/doc" });
      throw new Error(name);
    });
    const logs: string[] = [];
    const outcome = await runCliVerb(["doc", "read", "notes/a.md", "--out", scratch], {
      env: { DRAFTMESH_WS: "ws-1" },
      cwd: workspace,
      stateDir,
      agentName: "Codex CLI",
      realpath: (value: string) => fs.realpath(value),
      readFile: (value: string) => fs.readFile(value, "utf8"),
      readStdin: async () => "",
      writeFile: (value: string, body: string) => fs.writeFile(value, body, "utf8"),
      now: () => new Date("2026-09-19T00:00:00.000Z"),
      connect: async () => fake,
      log: (line) => logs.push(line),
      warn: vi.fn(),
    });
    expect(outcome.exitCode).toBe(0);
    expect(await fs.readFile(scratch, "utf8")).toBe(content);
    const canonicalScratch = await fs.realpath(scratch);
    expect(
      await createReadLedger(stateDir, "Codex CLI").get("ws-1", "notes/a.md", canonicalScratch)
    ).toMatchObject({ versionId: "v1", sourcePath: canonicalScratch });
    expect(calls).toEqual(["list_workspaces", "read_doc"]);
    expect(logs[0]).toContain("v1");
  });

  it("writes exact bytes with --out --json and prints only export metadata", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "draftmesh-cli-json-out-"));
    temporaryDirectories.push(root);
    const workspace = path.join(root, "workspace");
    const scratch = path.join(root, "scratch.md");
    await fs.mkdir(workspace);
    const content = "Secret prose\n<!-- @draftmesh{\"type\":\"comment\"} -->\n";
    const fake = client(async (name) => {
      if (name === "list_workspaces") return json([{ ws: "ws-1", path: workspace }]);
      if (name === "read_doc") return json({ content, versionId: "v7", uiUrl: "http://ui/doc" });
      throw new Error(name);
    });
    const logs: string[] = [];
    const outcome = await runCliVerb(
      ["doc", "read", "notes/a.md", "--out", scratch, "--json"],
      {
        env: { DRAFTMESH_WS: "ws-1" }, cwd: workspace, stateDir: path.join(root, "state"), agentName: "Codex CLI",
        realpath: (value) => fs.realpath(value), readFile: (value) => fs.readFile(value, "utf8"),
        readStdin: async () => "", writeFile: (value, body) => fs.writeFile(value, body, "utf8"),
        now: () => new Date("2026-09-27T00:00:00.000Z"), connect: async () => fake,
        log: (line) => logs.push(line), warn: vi.fn(),
      }
    );
    expect(outcome).toEqual({ exitCode: 0 });
    expect(await fs.readFile(scratch, "utf8")).toBe(content);
    expect(JSON.parse(logs[0]!)).toEqual({
      versionId: "v7",
      bytes: Buffer.byteLength(content),
      out: scratch,
      uiUrl: "http://ui/doc",
    });
    expect(logs[0]).not.toContain("Secret prose");
    expect(logs[0]).not.toContain("@draftmesh");
  });

  it.skipIf(NO_READONLY_DIRS)("still delivers --out when the state dir is read-only, and says what was lost (#383 T4.2)", async () => {
    // Codex CLI's default `workspace-write` sandbox makes ~/.draftmesh
    // read-only while loopback stays reachable, so the ledger write EPERMs
    // AFTER the scratch file is on disk and the document is in hand. Failing
    // there threw away completed work; the read now succeeds and names the
    // flag that recovers the lost base.
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "draftmesh-cli-ro-"));
    temporaryDirectories.push(root);
    const stateDir = path.join(root, "state");
    const workspace = path.join(root, "workspace");
    const scratch = path.join(root, "scratch.md");
    await fs.mkdir(workspace);
    await fs.mkdir(stateDir);
    await fs.chmod(stateDir, 0o500);
    const warnings: string[] = [];
    try {
      const fake = client(async (name) => {
        if (name === "list_workspaces") return json([{ ws: "ws-1", path: workspace }]);
        if (name === "read_doc") return json({ content: "Hello\n", versionId: "v7" });
        throw new Error(name);
      });
      const outcome = await runCliVerb(["doc", "read", "a.md", "--out", scratch], {
        env: { DRAFTMESH_WS: "ws-1" },
        cwd: workspace,
        stateDir,
        agentName: "Codex CLI",
        realpath: (value) => fs.realpath(value),
        readFile: (value) => fs.readFile(value, "utf8"),
        readStdin: async () => "",
        writeFile: (value, body) => fs.writeFile(value, body, "utf8"),
        now: () => new Date("2026-09-20T00:00:00.000Z"),
        connect: async () => fake,
        log: vi.fn(),
        warn: (line: string) => warnings.push(line),
      });

      expect(outcome.exitCode).toBe(0);
      expect(await fs.readFile(scratch, "utf8")).toBe("Hello\n");
      expect(warnings.join("\n")).toContain("--base v7");
    } finally {
      await fs.chmod(stateDir, 0o700);
    }
  });

  it.skipIf(NO_READONLY_DIRS)("names the STALE base that a failed ledger write leaves behind", async () => {
    // The sharp edge of making the write best-effort: the file is untouched,
    // so yesterday's row for this same (workspace, doc, scratch file) survives
    // and `doc save --from` would send a base this person never read — refused
    // as a conflict, for a reason they cannot connect to anything they did.
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "draftmesh-cli-stale-"));
    temporaryDirectories.push(root);
    const stateDir = path.join(root, "state");
    const workspace = path.join(root, "workspace");
    const scratch = path.join(root, "scratch.md");
    await fs.mkdir(workspace);
    const canonicalScratch = path.join(await fs.realpath(root), "scratch.md");

    // Day 1, writable: v1 is recorded.
    await createReadLedger(stateDir, "Codex CLI").put({
      workspaceId: "ws-1",
      docPath: "a.md",
      sourcePath: canonicalScratch,
      versionId: "v1",
      readAt: "2026-09-19T00:00:00.000Z",
    });
    // Day 1 already created `cli/reads/`, so locking the state dir root would
    // only block the mkdir — the leaf is where the temp file actually lands.
    const ledgerDir = path.join(stateDir, "cli", "reads");
    await fs.chmod(ledgerDir, 0o500);

    const warnings: string[] = [];
    try {
      // Day 2, read-only: the same read delivers v9.
      const fake = client(async (name) => {
        if (name === "list_workspaces") return json([{ ws: "ws-1", path: workspace }]);
        if (name === "read_doc") return json({ content: "Nine\n", versionId: "v9" });
        throw new Error(name);
      });
      const outcome = await runCliVerb(["doc", "read", "a.md", "--out", scratch], {
        env: { DRAFTMESH_WS: "ws-1" },
        cwd: workspace,
        stateDir,
        agentName: "Codex CLI",
        realpath: (value) => fs.realpath(value),
        readFile: (value) => fs.readFile(value, "utf8"),
        readStdin: async () => "",
        writeFile: (value, body) => fs.writeFile(value, body, "utf8"),
        now: () => new Date("2026-09-20T00:00:00.000Z"),
        connect: async () => fake,
        log: vi.fn(),
        warn: (line: string) => warnings.push(line),
      });

      expect(outcome.exitCode).toBe(0);
      const said = warnings.join("\n");
      expect(said).toContain("v1");
      expect(said).toContain("refused as a conflict");
      expect(said).toContain("--base v9");
      // `doc suggest --from` takes its base from its own fresh read, so telling
      // the person it needs --base would send them after a flag it ignores.
      expect(said).not.toContain("suggesting");
      // The stale row really is what a later --from would find.
      expect(
        await createReadLedger(stateDir, "Codex CLI").get("ws-1", "a.md", canonicalScratch)
      ).toMatchObject({ versionId: "v1" });
    } finally {
      await fs.chmod(ledgerDir, 0o700);
    }
  });

  it("creates a new text document from a scratch file, then uses its saved version", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "draftmesh-cli-nobase-"));
    temporaryDirectories.push(root);
    const source = path.join(root, "edited.md");
    await fs.writeFile(source, "Edited\n");
    const calls: Array<Record<string, unknown>> = [];
    const fake = client(async (name, args) => {
      expect(name).toBe("save_doc");
      calls.push(args);
      return json({ versionId: calls.length === 1 ? "v1" : "v2" });
    });
    const seams = {
      env: { DRAFTMESH_WS: "ws-1" },
      cwd: root,
      stateDir: path.join(root, "state"),
      agentName: "Codex CLI",
      realpath: (value: string) => fs.realpath(value),
      readFile: (value: string) => fs.readFile(value, "utf8"),
      readStdin: async () => "",
      writeFile: (value: string, body: string) => fs.writeFile(value, body, "utf8"),
      now: () => new Date("2026-09-20T00:00:00.000Z"),
      connect: async () => fake,
      log: vi.fn(),
      warn: vi.fn(),
    };
    expect(await runCliVerb(["doc", "save", "a.md", "--from", source], seams)).toEqual({ exitCode: 0 });
    expect(calls[0]).toEqual({ workspaceId: "ws-1", path: "a.md", content: "Edited\n" });
    expect(await createReadLedger(seams.stateDir, "Codex CLI").get("ws-1", "a.md", await fs.realpath(source)))
      .toMatchObject({ versionId: "v1" });
    expect(await runCliVerb(["doc", "save", "a.md", "--from", source], seams)).toEqual({ exitCode: 0 });
    expect(calls[1]).toEqual({ workspaceId: "ws-1", path: "a.md", baseVersionId: "v1", content: "Edited\n" });
  });

  it("does not retry create form against an existing document or record a false base", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "draftmesh-cli-create-refused-"));
    temporaryDirectories.push(root);
    const source = path.join(root, "scratch.md");
    await fs.writeFile(source, "New content\n");
    const calls: Array<Record<string, unknown>> = [];
    const fake = client(async (name, args) => {
      expect(name).toBe("save_doc");
      calls.push(args);
      return { isError: true, content: [{ type: "text", text: JSON.stringify({
        code: "base_required", action: "recover_base", retryable: false,
        message: "This document moved on since you loaded it. Recover by calling read_doc again.",
      }) }] };
    });
    const warnings: string[] = [];
    const stateDir = path.join(root, "state");
    const outcome = await runCliVerb(["doc", "save", "a.md", "--from", source], {
      env: { DRAFTMESH_WS: "ws-1" }, cwd: root, stateDir, agentName: "Codex CLI",
      realpath: (value) => fs.realpath(value), readFile: (value) => fs.readFile(value, "utf8"),
      readStdin: async () => "", writeFile: async () => {}, now: () => new Date(),
      connect: async () => fake, log: vi.fn(), warn: (line) => warnings.push(line),
    });
    expect(outcome).toEqual({ exitCode: 1 });
    expect(calls).toEqual([{ workspaceId: "ws-1", path: "a.md", content: "New content\n" }]);
    expect(await createReadLedger(stateDir, "Codex CLI").get("ws-1", "a.md", await fs.realpath(source)))
      .toBeUndefined();
    expect(warnings.join("\n")).toContain("A safe base is required to update this existing document.");
    expect(warnings.join("\n")).toContain("draftmesh doc read <path> --out <new-scratch-file>");
    expect(warnings.join("\n")).not.toContain("read_doc");
  });

  it("submits a stale recorded base once and never falls back to create form", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "draftmesh-cli-stale-save-"));
    temporaryDirectories.push(root);
    const source = path.join(root, "scratch.md");
    await fs.writeFile(source, "Edited\n");
    const ledger = createReadLedger(root, "Codex CLI");
    await ledger.put({ workspaceId: "ws-1", docPath: "a.md", sourcePath: await fs.realpath(source), versionId: "v-old", readAt: "1" });
    const calls: Array<Record<string, unknown>> = [];
    const fake = client(async (_name, args) => {
      calls.push(args);
      return { isError: true, content: [{ type: "text", text: JSON.stringify({
        code: "precondition_failed", action: "repull_reapply", retryable: false,
        message: "This document changed since you loaded it. Recover by calling read_doc again.",
      }) }] };
    });
    const outcome = await runCliVerb(["doc", "save", "a.md", "--from", source], {
      env: { DRAFTMESH_WS: "ws-1" }, cwd: root, stateDir: root, agentName: "Codex CLI",
      realpath: (value) => fs.realpath(value), readFile: (value) => fs.readFile(value, "utf8"),
      readStdin: async () => "", writeFile: async () => {}, now: () => new Date(),
      connect: async () => fake, log: vi.fn(), warn: vi.fn(),
    });
    expect(outcome).toEqual({ exitCode: 1 });
    expect(calls).toEqual([{ workspaceId: "ws-1", path: "a.md", baseVersionId: "v-old", content: "Edited\n" }]);
    expect(await ledger.get("ws-1", "a.md", await fs.realpath(source))).toMatchObject({ versionId: "v-old" });
  });

  it("uses the ledger base for save --from", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "draftmesh-cli-save-"));
    temporaryDirectories.push(root);
    const source = path.join(root, "edited.md");
    await fs.writeFile(source, "Edited\n");
    const canonicalSource = await fs.realpath(source);
    await createReadLedger(root, "Codex CLI").put({
      workspaceId: "ws-1",
      docPath: "notes/a.md",
      sourcePath: canonicalSource,
      versionId: "v1",
      readAt: "2026-09-19T00:00:00.000Z",
    });
    const calls: Array<Record<string, unknown>> = [];
    const fake = client(async (name, args) => {
      expect(name).toBe("save_doc");
      calls.push(args);
      return json({ versionId: "v2", uiUrl: "http://ui/doc" });
    });
    const outcome = await runCliVerb(
      ["doc", "save", "notes/a.md", "--from", source, "--ws", "ws-1"],
      {
        env: {},
        cwd: root,
        stateDir: root,
        agentName: "Codex CLI",
        realpath: (value) => fs.realpath(value),
        readFile: (value) => fs.readFile(value, "utf8"),
        readStdin: async () => "",
        writeFile: async () => {},
        now: () => new Date("2026-09-19T00:00:00.000Z"),
        connect: async () => fake,
        log: vi.fn(),
        warn: vi.fn(),
      }
    );
    expect(outcome.exitCode).toBe(0);
    expect(calls).toEqual([
      { workspaceId: "ws-1", path: "notes/a.md", baseVersionId: "v1", content: "Edited\n" },
    ]);
    expect((await runCliVerb(
      ["doc", "save", "notes/a.md", "--from", source, "--ws", "ws-1", "--base", "v-explicit"],
      {
        env: {}, cwd: root, stateDir: root, agentName: "Codex CLI",
        realpath: (value) => fs.realpath(value), readFile: (value) => fs.readFile(value, "utf8"),
        readStdin: async () => "", writeFile: async () => {}, now: () => new Date(),
        connect: async () => fake, log: vi.fn(), warn: vi.fn(),
      }
    )).exitCode).toBe(0);
    expect(calls[1]).toMatchObject({ path: "notes/a.md", baseVersionId: "v-explicit" });
  });

  it("applies normal JSON field projection to save --from results", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "draftmesh-cli-save-fields-"));
    temporaryDirectories.push(root);
    const source = path.join(root, "edited.md");
    await fs.writeFile(source, "Edited\n");
    const fake = client(async () => json({ versionId: "v2", uiUrl: "http://ui/doc", ignored: true }));
    const logs: string[] = [];
    const outcome = await runCliVerb(
      ["doc", "save", "notes/a.md", "--from", source, "--ws", "ws-1", "--base", "v1", "--json", "--fields", "versionId"],
      {
        env: {}, cwd: root, stateDir: root, agentName: "Codex CLI",
        realpath: (value) => fs.realpath(value), readFile: (value) => fs.readFile(value, "utf8"),
        readStdin: async () => "", writeFile: async () => {}, now: () => new Date(),
        connect: async () => fake, log: (line) => logs.push(line), warn: vi.fn(),
      }
    );
    expect(outcome).toEqual({ exitCode: 0 });
    expect(JSON.parse(logs[0]!)).toEqual({ versionId: "v2" });
  });

  it("warns on stderr when save --from orphaned open markers (issue #453)", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "draftmesh-cli-orphan-"));
    temporaryDirectories.push(root);
    const source = path.join(root, "edited.md");
    await fs.writeFile(source, "Edited\n");
    const orphanedMarkers = [{ markerId: "q-1", type: "question", quote: "I have not decided" }];
    const fake = client(async () => json({ versionId: "v2", orphanedMarkers }));
    const logs: string[] = [];
    const warnings: string[] = [];
    const outcome = await runCliVerb(
      ["doc", "save", "notes/a.md", "--from", source, "--ws", "ws-1", "--base", "v1"],
      {
        env: {},
        cwd: root,
        stateDir: root,
        agentName: "Codex CLI",
        realpath: (value) => fs.realpath(value),
        readFile: (value) => fs.readFile(value, "utf8"),
        readStdin: async () => "",
        writeFile: async () => {},
        now: () => new Date("2026-09-19T00:00:00.000Z"),
        connect: async () => fake,
        log: (line: string) => logs.push(line),
        warn: (line: string) => warnings.push(line),
      }
    );
    expect(outcome.exitCode).toBe(0);
    expect(JSON.parse(logs.join("\n"))).toMatchObject({ orphanedMarkers });
    expect(warnings.join("\n")).toContain('question q-1 ("I have not decided")');
  });

  it("binds automatic save bases to the exported scratch path", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "draftmesh-cli-ledger-"));
    temporaryDirectories.push(root);
    const first = path.join(root, "first.md");
    const second = path.join(root, "second.md");
    const ledger = createReadLedger(root, "Codex CLI");
    await ledger.put({ workspaceId: "ws-1", docPath: "a.md", sourcePath: first, versionId: "v1", readAt: "1" });
    await ledger.put({ workspaceId: "ws-1", docPath: "a.md", sourcePath: second, versionId: "v2", readAt: "2" });
    expect(await ledger.get("ws-1", "a.md", first)).toMatchObject({ versionId: "v1" });
    expect(await ledger.get("ws-1", "a.md", second)).toMatchObject({ versionId: "v2" });
  });

  it("refuses --out inside any registered workspace and refuses section exports", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "draftmesh-cli-output-"));
    temporaryDirectories.push(root);
    const workspace = path.join(root, "workspace");
    await fs.mkdir(workspace);
    const calls: string[] = [];
    const fake = client(async (name) => {
      calls.push(name);
      if (name === "list_workspaces") return json([{ ws: "ws-1", path: workspace }]);
      return json({ content: "unsafe", versionId: "v1" });
    });
    const seams = {
      env: { DRAFTMESH_WS: "ws-1" }, cwd: root, stateDir: root, agentName: "Codex CLI",
      realpath: (value: string) => fs.realpath(value), readFile: (value: string) => fs.readFile(value, "utf8"),
      readStdin: async () => "", writeFile: (value: string, body: string) => fs.writeFile(value, body),
      now: () => new Date(), connect: async () => fake, log: vi.fn(), warn: vi.fn(),
    };
    expect((await runCliVerb(["doc", "read", "a.md", "--out", path.join(workspace, "b.md")], seams)).exitCode).toBe(2);
    expect(calls).toEqual(["list_workspaces"]);
    calls.length = 0;
    expect((await runCliVerb(["doc", "read", "a.md", "--section", "intro", "--out", path.join(root, "scratch.md")], seams)).exitCode).toBe(2);
    expect(calls).toEqual([]);
  });

  describe("paged reads and --out (#826)", () => {
    async function setup(readResult: Record<string, unknown>) {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "draftmesh-cli-paged-"));
      temporaryDirectories.push(root);
      const workspace = path.join(root, "workspace");
      await fs.mkdir(workspace);
      const stateDir = path.join(root, "state");
      const scratch = path.join(root, "scratch.md");
      const calls: Array<[string, Record<string, unknown>]> = [];
      const fake = client(async (name, args) => {
        calls.push([name, args]);
        if (name === "list_workspaces") return json([{ ws: "ws-1", path: workspace }]);
        if (name === "read_doc") return json(readResult);
        throw new Error(name);
      });
      const logs: string[] = [];
      const warnings: string[] = [];
      const seams = {
        env: { DRAFTMESH_WS: "ws-1" }, cwd: root, stateDir, agentName: "Codex CLI",
        realpath: (value: string) => fs.realpath(value), readFile: (value: string) => fs.readFile(value, "utf8"),
        readStdin: async () => "", writeFile: (value: string, body: string) => fs.writeFile(value, body, "utf8"),
        now: () => new Date("2026-10-03T00:00:00.000Z"), connect: async () => fake,
        log: (line: string) => logs.push(line), warn: (line: string) => warnings.push(line),
      };
      return { root, stateDir, scratch, calls, logs, warnings, seams };
    }

    async function exists(file: string): Promise<boolean> {
      return fs.access(file).then(() => true, () => false);
    }

    it.each([
      [["--limit", "10"]],
      [["--offset", "5"]],
      [["--offset", "0", "--limit", "10"]],
    ])("refuses %j with --out, naming the page risk, before reading or writing", async (paging) => {
      const h = await setup({ content: "0123456789", versionId: "v1" });
      const outcome = await runCliVerb(["doc", "read", "a.md", ...paging, "--out", h.scratch], h.seams);
      expect(outcome).toEqual({ exitCode: 2 });
      expect(h.warnings.join("\n")).toContain(
        "--out requires a whole-document read. Remove --offset/--limit so a later save cannot replace the document with one page."
      );
      expect(h.calls).toEqual([]);
      expect(await exists(h.scratch)).toBe(false);
      expect(await exists(path.join(h.stateDir, "cli", "reads"))).toBe(false);
    });

    it("refuses a paged response at execution time with no scratch file and no ledger entry", async () => {
      // A host that pages a read nobody asked to page must still never leave
      // one page in a scratch file whose ledger row names the whole version.
      const h = await setup({
        content: "0123456789", versionId: "v1", offset: 0, nextOffset: 10, totalLength: 91,
      });
      const outcome = await runCliVerb(["doc", "read", "a.md", "--out", h.scratch], h.seams);
      expect(outcome).toEqual({ exitCode: 1 });
      expect(h.warnings.join("\n")).toContain("nothing was written");
      expect(h.calls.map(([name]) => name)).toEqual(["list_workspaces", "read_doc"]);
      expect(await exists(h.scratch)).toBe(false);
      expect(await createReadLedger(h.stateDir, "Codex CLI").get("ws-1", "a.md", h.scratch)).toBeUndefined();
      expect(await exists(path.join(h.stateDir, "cli", "reads"))).toBe(false);
    });

    it("still forwards a paged read without --out and prints its page metadata", async () => {
      const page = { content: "0123456789", versionId: "v1", offset: 0, nextOffset: 10, totalLength: 91, pagingHint: "Partial document" };
      const h = await setup(page);
      const outcome = await runCliVerb(["doc", "read", "a.md", "--limit", "10", "--json"], h.seams);
      expect(outcome).toEqual({ exitCode: 0 });
      expect(h.calls).toEqual([["read_doc", { workspaceId: "ws-1", path: "a.md", limit: 10 }]]);
      expect(JSON.parse(h.logs[0]!)).toMatchObject({ nextOffset: 10, totalLength: 91, pagingHint: "Partial document" });
      expect(await exists(path.join(h.stateDir, "cli", "reads"))).toBe(false);
    });

    it("keeps the unpaged --out round trip byte-faithful and ledgered", async () => {
      const content = "x".repeat(91) + "\n<!-- @draftmesh{\"type\":\"comment\"} -->\n";
      const h = await setup({ content, versionId: "v1" });
      const outcome = await runCliVerb(["doc", "read", "a.md", "--out", h.scratch], h.seams);
      expect(outcome).toEqual({ exitCode: 0 });
      expect(h.calls[1]).toEqual(["read_doc", { workspaceId: "ws-1", path: "a.md" }]);
      expect(await fs.readFile(h.scratch, "utf8")).toBe(content);
      expect(
        await createReadLedger(h.stateDir, "Codex CLI").get("ws-1", "a.md", await fs.realpath(h.scratch))
      ).toMatchObject({ versionId: "v1" });
    });
  });

  it("credits doc suggest --from to the submitting assistant, not the ledger's reader (#828)", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "draftmesh-cli-suggest-identity-"));
    temporaryDirectories.push(root);
    const source = path.join(root, "edited.md");
    await fs.writeFile(source, "After\n");
    // The scratch copy was read (ledgered) under a different assistant name.
    await createReadLedger(root, "Claude Code").put({
      workspaceId: "ws-1", docPath: "notes/a.md", sourcePath: await fs.realpath(source),
      versionId: "v-ledger", readAt: "1",
    });
    const calls: Array<[string, Record<string, unknown>]> = [];
    const fake = client(async (name, args) => {
      calls.push([name, args]);
      if (name === "read_doc") return json({ content: "Before\n", versionId: "v-fresh" });
      return json({ marker: { id: "s-1" }, versionId: "v-after" });
    });
    const connect = vi.fn(async () => fake);
    const outcome = await runCliVerb(
      ["doc", "suggest", "notes/a.md", "--from", source, "--ws", "ws-1", "--agent", "Codex CLI"],
      {
        env: {}, cwd: root, stateDir: root, agentName: "Claude Code",
        realpath: (value) => fs.realpath(value), readFile: (value) => fs.readFile(value, "utf8"),
        readStdin: async () => "", writeFile: async () => {}, now: () => new Date(),
        connect, log: vi.fn(), warn: vi.fn(),
      }
    );
    expect(outcome).toEqual({ exitCode: 0 });
    // The session (and so the proposal's attribution) belongs to the invoker.
    expect(connect).toHaveBeenCalledExactlyOnceWith("Codex CLI");
    // The base comes from a fresh canonical read, never the other name's ledger row.
    expect(calls.map(([name]) => name)).toEqual(["read_doc", "suggest_edit"]);
    expect(calls[1]![1]).toMatchObject({ baseVersionId: "v-fresh", replacement: "After\n" });
  });

  it("dry-runs file-backed suggestions without writing", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "draftmesh-cli-suggest-"));
    temporaryDirectories.push(root);
    const source = path.join(root, "edited.md");
    await fs.writeFile(source, "After\n");
    const calls: string[] = [];
    const fake = client(async (name) => {
      calls.push(name);
      return json({ content: "Before\n", versionId: "v1" });
    });
    const logs: string[] = [];
    const outcome = await runCliVerb(
      ["doc", "suggest", "notes/a.md", "--from", source, "--dry-run", "--ws", "ws-1"],
      {
        env: {},
        cwd: root,
        stateDir: root,
        agentName: "Codex CLI",
        realpath: (value) => fs.realpath(value),
        readFile: (value) => fs.readFile(value, "utf8"),
        readStdin: async () => "",
        writeFile: async () => {},
        now: () => new Date("2026-09-19T00:00:00.000Z"),
        connect: async () => fake,
        log: (line) => logs.push(line),
        warn: vi.fn(),
      }
    );
    expect(outcome.exitCode).toBe(0);
    expect(calls).toEqual(["read_doc"]);
    expect(logs[0]).toContain("Hunk 1");
  });
});

describe("doc read --out never destroys an unsaved scratch edit (#1153)", () => {
  async function fixture() {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "draftmesh-cli-clobber-"));
    temporaryDirectories.push(root);
    const workspace = path.join(root, "workspace");
    await fs.mkdir(workspace);
    // A fake host: one document whose content and version another writer can move.
    const doc = { content: "Original\n", versionId: "v1" };
    const calls: Array<[string, Record<string, unknown>]> = [];
    const fake = client(async (name, args) => {
      calls.push([name, args]);
      if (name === "list_workspaces") return json([{ ws: "ws-1", path: workspace }]);
      if (name === "read_doc") return json({ content: doc.content, versionId: doc.versionId });
      if (name === "save_doc") {
        if (args["baseVersionId"] !== doc.versionId) {
          return { isError: true, content: [{ type: "text", text: JSON.stringify({
            code: "precondition_failed", action: "repull_reapply", retryable: false,
            message: "This document changed since you loaded it.",
          }) }] };
        }
        doc.content = String(args["content"]);
        doc.versionId = `${doc.versionId}+`;
        return json({ versionId: doc.versionId });
      }
      if (name === "suggest_edit") return json({ versionId: `${doc.versionId}s`, marker: { id: "s-1" } });
      throw new Error(name);
    });
    const warnings: string[] = [];
    const run = (argv: string[]) => runCliVerb([...argv, "--ws", "ws-1"], {
      env: {}, cwd: root, stateDir: path.join(root, "state"), agentName: "Codex CLI",
      realpath: (value) => fs.realpath(value), readFile: (value) => fs.readFile(value, "utf8"),
      readStdin: async () => "", writeFile: (value, body) => fs.writeFile(value, body, "utf8"),
      now: () => new Date("2026-10-21T00:00:00.000Z"), connect: async () => fake,
      log: vi.fn(), warn: (line) => warnings.push(line),
    });
    return { root, doc, calls, warnings, run, stateDir: path.join(root, "state") };
  }

  it("follows the stale-save remediation literally and keeps the edit", async () => {
    const { root, doc, warnings, run } = await fixture();
    const scratch = path.join(root, "f.md");
    expect(await run(["doc", "read", "p.md", "--out", scratch])).toEqual({ exitCode: 0 });
    await fs.writeFile(scratch, "Original\nMy edit\n");
    doc.content = "Original\nTheirs\n";
    doc.versionId = "v2";
    expect(await run(["doc", "save", "p.md", "--from", scratch])).toEqual({ exitCode: 1 });
    const remediation = warnings.at(-1)!;
    expect(remediation).toContain("--out <new-scratch-file>");
    expect(remediation).toContain("Nothing you sent was saved.");

    // An agent that reuses the same file anyway is refused, and the edit survives.
    expect(await run(["doc", "read", "p.md", "--out", scratch])).toEqual({ exitCode: 1 });
    expect(warnings.at(-1)).toContain("has changes DraftMesh has not saved");
    expect(await fs.readFile(scratch, "utf8")).toBe("Original\nMy edit\n");

    // Following the remediation as printed: a new file, the change carried across, saved.
    const fresh = path.join(root, "f.current.md");
    expect(await run(["doc", "read", "p.md", "--out", fresh])).toEqual({ exitCode: 0 });
    await fs.writeFile(fresh, "Original\nTheirs\nMy edit\n");
    expect(await run(["doc", "save", "p.md", "--from", fresh])).toEqual({ exitCode: 0 });
    expect(doc.content).toBe("Original\nTheirs\nMy edit\n");
  });

  it("re-reads over a file DraftMesh wrote or saved, unchanged since", async () => {
    const { root, doc, run } = await fixture();
    const scratch = path.join(root, "f.md");
    expect(await run(["doc", "read", "p.md", "--out", scratch])).toEqual({ exitCode: 0 });
    doc.content = "Moved on\n";
    doc.versionId = "v2";
    expect(await run(["doc", "read", "p.md", "--out", scratch])).toEqual({ exitCode: 0 });
    expect(await fs.readFile(scratch, "utf8")).toBe("Moved on\n");
    // A saved edit is no longer unsaved: the next read may replace it.
    await fs.writeFile(scratch, "Moved on\nSaved edit\n");
    expect(await run(["doc", "save", "p.md", "--from", scratch])).toEqual({ exitCode: 0 });
    doc.content = "Third\n";
    expect(await run(["doc", "read", "p.md", "--out", scratch])).toEqual({ exitCode: 0 });
    expect(await fs.readFile(scratch, "utf8")).toBe("Third\n");
  });

  it("re-reads over a scratch file whose edit was proposed with doc suggest --from", async () => {
    const { root, doc, run } = await fixture();
    const scratch = path.join(root, "s.md");
    expect(await run(["doc", "read", "p.md", "--out", scratch])).toEqual({ exitCode: 0 });
    await fs.writeFile(scratch, "Original\nProposed\n");
    expect(await run(["doc", "suggest", "p.md", "--from", scratch])).toEqual({ exitCode: 0 });
    // The skill's next step: read the canonical document again, into the same file.
    doc.content = "Original\n<!-- marker -->\n";
    expect(await run(["doc", "read", "p.md", "--out", scratch])).toEqual({ exitCode: 0 });
    expect(await fs.readFile(scratch, "utf8")).toBe("Original\n<!-- marker -->\n");
  });

  it("treats a scratch file whose only ledger rows predate the hash as DraftMesh's", async () => {
    const { root, run, stateDir } = await fixture();
    const scratch = path.join(root, "old.md");
    await fs.writeFile(scratch, "Read by 0.3.23\n");
    await createReadLedger(stateDir, "Codex CLI").put({
      workspaceId: "ws-1", docPath: "p.md", sourcePath: await fs.realpath(scratch), versionId: "v0", readAt: "1",
    });
    expect(await run(["doc", "read", "p.md", "--out", scratch])).toEqual({ exitCode: 0 });
    expect(await fs.readFile(scratch, "utf8")).toBe("Original\n");
  });

  it("keeps a file DraftMesh never wrote unless --force, and refuses --force without --out", async () => {
    const { root, calls, warnings, run } = await fixture();
    const notes = path.join(root, "notes.md");
    await fs.writeFile(notes, "My own notes\n");
    expect(await run(["doc", "read", "p.md", "--out", notes])).toEqual({ exitCode: 1 });
    expect(warnings.at(-1)).toContain("DraftMesh has no record of writing");
    expect(await fs.readFile(notes, "utf8")).toBe("My own notes\n");
    expect(await run(["doc", "read", "p.md", "--out", notes, "--force"])).toEqual({ exitCode: 0 });
    expect(await fs.readFile(notes, "utf8")).toBe("Original\n");
    const before = calls.length;
    expect(await run(["doc", "read", "p.md", "--force"])).toEqual({ exitCode: 2 });
    expect(calls.length).toBe(before);
    // An empty file has nothing to lose.
    const empty = path.join(root, "empty.md");
    await fs.writeFile(empty, "");
    expect(await run(["doc", "read", "p.md", "--out", empty])).toEqual({ exitCode: 0 });
  });
});

describe("doc save --from an image (issue #473)", () => {
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00, 0x01]);

  async function stateDir(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dm-cli-image-"));
    temporaryDirectories.push(dir);
    return dir;
  }

  it("sends the file's exact bytes as contentBase64 and creates without a recorded base", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const connect = vi.fn(async () =>
      client(async (name, args) => {
        calls.push({ name, args });
        return json({ versionId: "v-img-1", contentHash: "sha256:x" });
      })
    );
    const readFile = vi.fn(async () => "never used for an image");
    const readFileBytes = vi.fn(async () => PNG);
    const result = await runCliVerb(["doc", "save", "shots/a.png", "--from", "./a.png"], {
      env: { DRAFTMESH_WS: "ws-1" }, cwd: "/work", stateDir: await stateDir(), agentName: "test",
      realpath: async (value) => value, readFile, readFileBytes, writeFile: vi.fn(async () => {}),
      readStdin: async () => "", now: () => new Date("2026-09-24T00:00:00Z"), connect,
      log: vi.fn(), warn: vi.fn(),
    });
    expect(result).toEqual({ exitCode: 0 });
    expect(readFile).not.toHaveBeenCalled();
    expect(readFileBytes).toHaveBeenCalledWith(path.resolve("/work", "./a.png"));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.name).toBe("save_doc");
    expect(calls[0]!.args).toEqual({
      workspaceId: "ws-1",
      path: "shots/a.png",
      contentBase64: Buffer.from(PNG).toString("base64"),
    });
  });

  it("creates a supported binary document without a recorded base", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const fake = client(async (_name, args) => {
      calls.push(args);
      return json({ versionId: "v-docx-1" });
    });
    const readFileBytes = vi.fn(async () => PNG);
    expect(await runCliVerb(["doc", "save", "notes.docx", "--from", "./notes.docx"], {
      env: { DRAFTMESH_WS: "ws-1" }, cwd: "/work", stateDir: await stateDir(), agentName: "test",
      realpath: async (value) => value, readFile: vi.fn(async () => "unused"), readFileBytes,
      writeFile: vi.fn(async () => {}), readStdin: async () => "", now: () => new Date(),
      connect: async () => fake, log: vi.fn(), warn: vi.fn(),
    })).toEqual({ exitCode: 0 });
    expect(readFileBytes).toHaveBeenCalledWith(path.resolve("/work", "./notes.docx"));
    expect(calls).toEqual([{ workspaceId: "ws-1", path: "notes.docx", contentBase64: Buffer.from(PNG).toString("base64") }]);
  });

  it("an explicit --base takes precedence; a text document without one uses create form", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const connect = vi.fn(async () =>
      client(async (_name, args) => {
        calls.push(args);
        return json({ versionId: "v2" });
      })
    );
    const seams = {
      env: { DRAFTMESH_WS: "ws-1" }, cwd: "/work", stateDir: await stateDir(), agentName: "test",
      realpath: async (value: string) => value, readFile: vi.fn(async () => "# text\n"),
      readFileBytes: vi.fn(async () => PNG), writeFile: vi.fn(async () => {}),
      readStdin: async () => "", now: () => new Date("2026-09-24T00:00:00Z"), connect,
      log: vi.fn(), warn: vi.fn(),
    };
    expect(await runCliVerb(["doc", "save", "shots/a.png", "--from", "./a.png", "--base", "v1"], seams))
      .toEqual({ exitCode: 0 });
    expect(calls[0]).toMatchObject({ path: "shots/a.png", baseVersionId: "v1" });
    expect(await runCliVerb(["doc", "save", "notes.md", "--from", "./notes.md"], seams)).toEqual({ exitCode: 0 });
    expect(calls[1]).toEqual({ workspaceId: "ws-1", path: "notes.md", content: "# text\n" });
  });
});

describe("doc suggest --from: single read, every hunk on that read's base (#587)", () => {
  async function runSuggest(
    original: string,
    edited: string,
    suggest: (args: Record<string, unknown>, call: number) => CallToolResult
  ) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "draftmesh-cli-suggest-587-"));
    temporaryDirectories.push(root);
    const source = path.join(root, "edited.md");
    await fs.writeFile(source, edited);
    const calls: Array<[string, Record<string, unknown>]> = [];
    let suggestCalls = 0;
    const fake = client(async (name, args) => {
      calls.push([name, args]);
      if (name === "read_doc") return json({ content: original, versionId: "v0" });
      suggestCalls += 1;
      return suggest(args, suggestCalls);
    });
    const logs: string[] = [];
    const warnings: string[] = [];
    const outcome = await runCliVerb(
      ["doc", "suggest", "notes/a.md", "--from", source, "--ws", "ws-1"],
      {
        env: {}, cwd: root, stateDir: root, agentName: "Codex CLI",
        realpath: (value) => fs.realpath(value), readFile: (value) => fs.readFile(value, "utf8"),
        readStdin: async () => "", writeFile: async () => {}, now: () => new Date(),
        connect: async () => fake, log: (line) => logs.push(line), warn: (line) => warnings.push(line),
      }
    );
    return { outcome, calls, logs, warnings };
  }

  it("doc suggest --from issues one read_doc for N hunks and sends every hunk on that read's versionId", async () => {
    const original = "alpha\nkeep one\nbeta\nkeep two\ngamma";
    const edited = "ALPHA\nkeep one\nBETA\nkeep two\nGAMMA";
    const { outcome, calls, logs } = await runSuggest(original, edited, (_args, n) =>
      json({ marker: { id: `s-${n}` }, versionId: `v${n}` })
    );
    expect(outcome).toEqual({ exitCode: 0 });
    expect(calls.map(([name]) => name)).toEqual(["read_doc", "suggest_edit", "suggest_edit", "suggest_edit"]);
    expect(calls.slice(1).map(([, args]) => args["baseVersionId"])).toEqual(["v0", "v0", "v0"]);
    expect(calls.slice(1).map(([, args]) => args["anchor"])).toEqual([
      { quote: "alpha\n", spliceByteOffset: 0 },
      { quote: "beta\n", spliceByteOffset: original.indexOf("beta\n") },
      { quote: "gamma", spliceByteOffset: original.indexOf("gamma") },
    ]);
    expect(logs[0]).toBe("s-1\ns-2\ns-3");
  });

  it("a hunk quote that also appears inside an existing envelope still counts as unique", async () => {
    const envelope = '<!-- @draftmesh{"type":"comment","id":"c-1","quote":"gamma"} -->';
    const original = `${envelope}\nbody\ngamma`;
    const hunks = buildSuggestionHunks(original, `${envelope}\nbody\nGAMMA`);
    expect(hunks).toHaveLength(1);
    expect(hunks[0]).toMatchObject({ quote: "gamma", replacement: "GAMMA" });
    const { outcome, calls } = await runSuggest(original, `${envelope}\nbody\nGAMMA`, () =>
      json({ marker: { id: "s-1" }, versionId: "v1" })
    );
    expect(outcome).toEqual({ exitCode: 0 });
    expect(calls[1]![1]["anchor"]).toEqual({ quote: "gamma", spliceByteOffset: original.lastIndexOf("gamma") });
  });

  it("an unreadable suggest_edit result stops with the created count", async () => {
    const { outcome, calls, warnings } = await runSuggest(
      "alpha\nkeep one\nbeta\nkeep two\ngamma",
      "ALPHA\nkeep one\nBETA\nkeep two\nGAMMA",
      (_args, n) => (n === 1 ? json({ marker: { id: "s-1" }, versionId: "v1" }) : json({ marker: { id: "s-2" } }))
    );
    expect(outcome).toEqual({ exitCode: 1 });
    expect(calls.filter(([name]) => name === "suggest_edit")).toHaveLength(2);
    expect(warnings).toEqual(["2 suggestions created before DraftMesh returned an unreadable response."]);
  });

  it("a 412 on a later hunk reports the created count", async () => {
    const { outcome, calls, warnings } = await runSuggest(
      "alpha\nkeep one\nbeta\nkeep two\ngamma",
      "ALPHA\nkeep one\nBETA\nkeep two\nGAMMA",
      (_args, n) =>
        n === 1
          ? json({ marker: { id: "s-1" }, versionId: "v1" })
          : {
              isError: true,
              content: [{ type: "text", text: JSON.stringify({ code: "precondition_failed", status: 412, message: "stale" }) }],
            }
    );
    expect(outcome).toEqual({ exitCode: 1 });
    expect(calls.filter(([name]) => name === "suggest_edit")).toHaveLength(2);
    expect(calls.filter(([name]) => name === "read_doc")).toHaveLength(1);
    expect(warnings[0]).toMatch(/^1 suggestion created before a later hunk lost its unique anchor\. Reread the document and retry\.\n/);
  });

  // #587 R1-2. The second hunk's quote is widened across a blank line to be
  // unique ("P1 b\n\nYes.\n"), and the first hunk's suggestion lands at the
  // end of the "P1 a / P1 b" paragraph — INSIDE that quote. Chaining the first
  // write's versionId wrote the second suggestion orphaned and exited 0.
  const R12_ORIGINAL = "P1 a\nP1 b\n\nYes.\nZ\n\nYes.\nW\n";
  const R12_EDITED = "P1 A\nP1 b\n\nNo.\nZ\n\nYes.\nW\n";
  const STAMP: AuthorStamp = {
    marker: { author: "Codex CLI", principalId: "agent-1", principalKind: "agent" },
    commitAuthor: { name: "Codex CLI", email: "agent@e.local" },
    usedFallback: false,
  };

  /**
   * suggest_edit as the real door answers it, over real engine bytes: the
   * per-document gate (a base other than now is stale), then the D2 one-shot
   * rebase (quote unique outside markers at base AND now, else the original
   * 412, no write), then the engine's own computeAddMarker.
   */
  function door(initial: string) {
    const versions = new Map<string, string>([["v0", initial]]);
    let head = "v0";
    let n = 0;
    const write = (args: Record<string, unknown>, offset: number) => {
      const anchor = args["anchor"] as { quote: string };
      const r = computeAddMarker(
        versions.get(head)!,
        {
          type: "suggestion",
          baseVersionId: head,
          anchor: { quote: anchor.quote, spliceByteOffset: offset },
          payload: { op: "replace", replacement: args["replacement"] },
        } as AddMarkerBody,
        STAMP,
        "notes/a.md"
      );
      if (!r.ok) throw new Error(r.code);
      n += 1;
      head = `v${n}`;
      versions.set(head, r.newContent);
      return json({ marker: r.marker, versionId: head });
    };
    const stale = (): CallToolResult => ({
      isError: true,
      content: [{ type: "text", text: JSON.stringify({ code: "precondition_failed", status: 412, message: "stale" }) }],
    });
    return {
      now: () => versions.get(head)!,
      suggest: (args: Record<string, unknown>): CallToolResult => {
        const anchor = args["anchor"] as { quote: string; spliceByteOffset: number };
        const base = args["baseVersionId"] as string;
        if (base === head) return write(args, anchor.spliceByteOffset);
        const prior = versions.get(base);
        if (prior === undefined) return stale();
        const plan = planAddMarkerRebase(prior, versions.get(head)!, anchor.quote);
        return plan.ok ? write(args, plan.spliceByteOffset) : stale();
      },
    };
  }

  it("R1-2: a hunk whose quote an earlier hunk's marker split is refused before any write, exit 1", async () => {
    const hunks = buildSuggestionHunks(R12_ORIGINAL, R12_EDITED);
    expect(hunks.map((h) => h.quote)).toEqual(["P1 a\n", "P1 b\n\nYes.\n"]);
    const server = door(R12_ORIGINAL);
    const { outcome, calls, warnings } = await runSuggest(R12_ORIGINAL, R12_EDITED, (args) => server.suggest(args));
    expect(outcome).toEqual({ exitCode: 1 });
    expect(calls.filter(([name]) => name === "suggest_edit").map(([, a]) => a["baseVersionId"])).toEqual(["v0", "v0"]);
    // The split is real: after hunk 1 the second quote no longer occurs.
    expect(exactQuoteOccurrences(server.now(), "P1 b\n\nYes.\n")).toHaveLength(0);
    // Exactly one suggestion was written, and it is anchored, not orphaned.
    expect(server.now().match(/"type":"suggestion"/g)).toHaveLength(1);
    expect(server.now()).not.toContain("No.");
    expect(warnings[0]).toMatch(/^1 suggestion created before a later hunk lost its unique anchor\. Reread the document and retry\.\n/);
  });

  it("an orphaned suggestion the server did write fails the run with the created count", async () => {
    const { outcome, warnings, logs } = await runSuggest(
      "alpha\nkeep one\nbeta\nkeep two\ngamma",
      "ALPHA\nkeep one\nBETA\nkeep two\nGAMMA",
      (_args, n) =>
        json({ marker: n === 2 ? { id: "s-2", orphaned: true } : { id: `s-${n}` }, versionId: `v${n}` })
    );
    expect(outcome).toEqual({ exitCode: 1 });
    expect(logs).toEqual([]);
    expect(warnings).toEqual([
      "1 suggestion created before a later hunk lost its unique anchor; that hunk's suggestion s-2 was written orphaned. Reject it, reread the document and retry.",
    ]);
  });

  it("independent hunks all land through the door on the one read's base", async () => {
    const original = "alpha\nkeep one\nbeta\nkeep two\ngamma\n";
    const server = door(original);
    const { outcome } = await runSuggest(original, "ALPHA\nkeep one\nBETA\nkeep two\nGAMMA\n", (args) =>
      server.suggest(args)
    );
    expect(outcome).toEqual({ exitCode: 0 });
    expect(server.now().match(/"type":"suggestion"/g)).toHaveLength(3);
    expect(server.now()).not.toMatch(/"orphaned"/);
  });

  it("#1182: carries --note to every hunk and --mentions-json to the first hunk only", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "draftmesh-cli-suggest-"));
    temporaryDirectories.push(root);
    const source = path.join(root, "edited.md");
    await fs.writeFile(source, "ALPHA\nkeep one\nbeta\nkeep two\nGAMMA");
    const calls: Array<[string, Record<string, unknown>]> = [];
    let n = 0;
    const fake = client(async (name, args) => {
      calls.push([name, args]);
      if (name === "read_doc") return json({ content: "alpha\nkeep one\nbeta\nkeep two\ngamma", versionId: "v1" });
      n += 1;
      return json({ marker: { id: `s-${n}` }, versionId: `v${n + 1}` });
    });
    const mentions = [{ name: "Priya", principalId: "p-1" }];
    const outcome = await runCliVerb(
      [
        "doc", "suggest", "notes/a.md", "--from", source, "--ws", "ws-1",
        "--note", "Matches the signed term sheet.", "--mentions-json", JSON.stringify(mentions),
      ],
      {
        env: {}, cwd: root, stateDir: root, agentName: "Codex CLI",
        realpath: (value) => fs.realpath(value), readFile: (value) => fs.readFile(value, "utf8"),
        readStdin: async () => "", writeFile: async () => {}, now: () => new Date(),
        connect: async () => fake, log: vi.fn(), warn: vi.fn(),
      }
    );
    expect(outcome).toEqual({ exitCode: 0 });
    const suggests = calls.filter(([name]) => name === "suggest_edit").map(([, args]) => args);
    expect(suggests).toHaveLength(2);
    expect(suggests[0]).toMatchObject({ note: "Matches the signed term sheet.", mentions });
    expect(suggests[1]).toMatchObject({ note: "Matches the signed term sheet." });
    expect(suggests[1]).not.toHaveProperty("mentions");
  });

  it.each([
    ["--op", "delete", "--op"],
    ["--replacement", "x", "--replacement"],
    ["--anchor-json", JSON.stringify({ quote: "alpha" }), "--anchor-json"],
    ["--base-version-id", "v0", "--base-version-id"],
  ])("#1182: refuses %s with --from by name, before connecting", async (flag, flagValue, named) => {
    const connect = vi.fn(async () => client(async () => json({})));
    const warn = vi.fn();
    expect(await runCliVerb(["doc", "suggest", "a.md", "--from", "/tmp/scratch.md", flag, flagValue], {
      env: { DRAFTMESH_WS: "ws-1" }, cwd: "/tmp", stateDir: "/tmp/unused-cli-state", agentName: "test",
      realpath: async (value) => value, readFile: vi.fn(async () => ""), writeFile: vi.fn(async () => {}),
      readStdin: async () => "", now: () => new Date(), connect, log: vi.fn(), warn,
    })).toEqual({ exitCode: 2 });
    expect(connect).not.toHaveBeenCalled();
    expect(String(warn.mock.calls[0]?.[0])).toContain(named);
  });

  it("#1182: refuses a malformed --mentions-json with --from before connecting", async () => {
    const connect = vi.fn(async () => client(async () => json({})));
    const warn = vi.fn();
    expect(await runCliVerb(["doc", "suggest", "a.md", "--from", "/tmp/scratch.md", "--mentions-json", '"bob"'], {
      env: { DRAFTMESH_WS: "ws-1" }, cwd: "/tmp", stateDir: "/tmp/unused-cli-state", agentName: "test",
      realpath: async (value) => value, readFile: vi.fn(async () => ""), writeFile: vi.fn(async () => {}),
      readStdin: async () => "", now: () => new Date(), connect, log: vi.fn(), warn,
    })).toEqual({ exitCode: 2 });
    expect(connect).not.toHaveBeenCalled();
    expect(String(warn.mock.calls[0]?.[0])).toContain("--mentions-json");
  });

  it("#1182: says which --from mentions reached nobody, and a first-hunk failure created nothing", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "draftmesh-cli-suggest-"));
    temporaryDirectories.push(root);
    const source = path.join(root, "edited.md");
    await fs.writeFile(source, "After\n");
    const seams = (fake: CliToolClient, warn: (line: string) => void) => ({
      env: {}, cwd: root, stateDir: root, agentName: "Codex CLI",
      realpath: (value: string) => fs.realpath(value), readFile: (value: string) => fs.readFile(value, "utf8"),
      readStdin: async () => "", writeFile: async () => {}, now: () => new Date(),
      connect: async () => fake, log: vi.fn(), warn,
    });
    const argv = ["doc", "suggest", "notes/a.md", "--from", source, "--ws", "ws-1", "--mentions-json", '[{"name":"Priya"}]'];
    const unresolved = vi.fn();
    expect(await runCliVerb(argv, seams(client(async (name) => name === "read_doc"
      ? json({ content: "Before\n", versionId: "v1" })
      : json({ marker: { id: "s-1" }, versionId: "v2", unresolvedMentions: [{ name: "Priya" }], unresolvedMentionsNote: "Nobody was notified." })
    ), unresolved))).toEqual({ exitCode: 0 });
    expect(unresolved).toHaveBeenCalledWith("Not notified: Priya. Nobody was notified.");

    const failed = vi.fn();
    expect(await runCliVerb(argv, seams(client(async (name) => name === "read_doc"
      ? json({ content: "Before\n", versionId: "v1" })
      : { isError: true, content: [{ type: "text", text: JSON.stringify({ code: "bad_request", message: "Bad mention." }) }] }
    ), failed))).toEqual({ exitCode: 1 });
    expect(String(failed.mock.calls[0]?.[0])).toMatch(/^No suggestion was created\./);
  });
});

describe("#1155: save --from names an --agent ledger mismatch", () => {
  async function harness(saveAgent: string) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "draftmesh-cli-agent-mismatch-"));
    temporaryDirectories.push(root);
    const source = path.join(root, "scratch.md");
    await fs.writeFile(source, "Edited\n");
    const canonical = await fs.realpath(source);
    const stateDir = path.join(root, "state");
    const calls: Array<Record<string, unknown>> = [];
    const fake = client(async (name, args) => {
      expect(name).toBe("save_doc");
      calls.push(args);
      return { isError: true, content: [{ type: "text", text: JSON.stringify({
        code: "base_required", action: "recover_base", retryable: false,
        message: "A base is required.",
      }) }] };
    });
    const warnings: string[] = [];
    const run = (...extra: string[]) => runCliVerb(["doc", "save", "a.md", "--from", source, ...extra], {
      env: { DRAFTMESH_WS: "ws-1" }, cwd: root, stateDir, agentName: saveAgent,
      realpath: (value) => fs.realpath(value), readFile: (value) => fs.readFile(value, "utf8"),
      readStdin: async () => "", writeFile: async () => {}, now: () => new Date(),
      connect: async () => fake, log: vi.fn(), warn: (line) => warnings.push(line),
    });
    return { root, source, canonical, stateDir, calls, warnings, run };
  }

  it("names the other agent whose ledger holds the read, keeps base_required, and sends no base", async () => {
    const h = await harness("x");
    await createReadLedger(h.stateDir, "CLI agent").put({
      workspaceId: "ws-1", docPath: "a.md", sourcePath: h.canonical, versionId: "v-other", readAt: "2026-10-01",
    });
    expect(await h.run()).toEqual({ exitCode: 1 });
    expect(h.calls).toEqual([{ workspaceId: "ws-1", path: "a.md", content: "Edited\n" }]);
    const text = h.warnings.join("\n");
    expect(text).toContain('was recorded for agent "CLI agent", not "x"');
    expect(text).toContain("pass the same --agent to doc read and doc save");
    expect(text).not.toContain("--out <new-scratch-file>");
    expect(await createReadLedger(h.stateDir, "x").get("ws-1", "a.md", h.canonical)).toBeUndefined();
  });

  it("keeps the code base_required in --json output and sends no base", async () => {
    const h = await harness("x");
    await createReadLedger(h.stateDir, "CLI agent").put({
      workspaceId: "ws-1", docPath: "a.md", sourcePath: h.canonical, versionId: "v-other", readAt: "2026-10-01",
    });
    expect(await h.run("--json")).toEqual({ exitCode: 1 });
    expect(h.calls[0]).not.toHaveProperty("baseVersionId");
    const envelope = JSON.parse(h.warnings.join("\n")) as Record<string, unknown>;
    expect(envelope["code"]).toBe("base_required");
    expect(envelope["action"]).toBe("recover_base");
    expect(String(envelope["message"])).toContain('for agent "CLI agent", not "x"');
  });

  it("says 'a different --agent' for a legacy ledger without agentName, and skips corrupt siblings", async () => {
    const h = await harness("x");
    const dir = path.join(h.stateDir, "cli", "reads");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "legacy.json"), JSON.stringify({ entries: [
      { workspaceId: "ws-1", docPath: "a.md", sourcePath: h.canonical, versionId: "v-legacy", readAt: "2026-09-01" },
    ] }));
    await fs.writeFile(path.join(dir, "corrupt.json"), "{not json");
    await fs.writeFile(path.join(dir, "odd.json"), JSON.stringify({ entries: "nope" }));
    expect(await h.run()).toEqual({ exitCode: 1 });
    expect(h.calls).toEqual([{ workspaceId: "ws-1", path: "a.md", content: "Edited\n" }]);
    const text = h.warnings.join("\n");
    expect(text).toContain('was recorded for a different --agent, not "x"');
  });

  it("keeps today's message when no agent has read this file", async () => {
    const h = await harness("x");
    await createReadLedger(h.stateDir, "CLI agent").put({
      workspaceId: "ws-1", docPath: "other.md", sourcePath: h.canonical, versionId: "v-other", readAt: "2026-10-01",
    });
    expect(await h.run()).toEqual({ exitCode: 1 });
    const text = h.warnings.join("\n");
    expect(text).toContain("A safe base is required to update this existing document.");
    expect(text).toContain("draftmesh doc read <path> --out <new-scratch-file>");
    expect(text).not.toContain("recorded for");
  });

  it("does not consult other ledgers when an explicit --base was sent", async () => {
    const h = await harness("x");
    await createReadLedger(h.stateDir, "CLI agent").put({
      workspaceId: "ws-1", docPath: "a.md", sourcePath: h.canonical, versionId: "v-other", readAt: "2026-10-01",
    });
    expect(await h.run("--base", "v-mine")).toEqual({ exitCode: 1 });
    expect(h.calls[0]).toMatchObject({ baseVersionId: "v-mine" });
    expect(h.warnings.join("\n")).not.toContain("recorded for");
  });

  it("writes the agent's name into its ledger file", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "draftmesh-cli-ledger-agent-"));
    temporaryDirectories.push(root);
    const ledger = createReadLedger(root, "Codex CLI");
    expect(await ledger.put({
      workspaceId: "ws-1", docPath: "a.md", sourcePath: "/s.md", versionId: "v1", readAt: "1",
    })).toEqual({ persisted: true });
    const [file] = await fs.readdir(path.join(root, "cli", "reads"));
    const parsed = JSON.parse(await fs.readFile(path.join(root, "cli", "reads", file ?? ""), "utf8")) as Record<string, unknown>;
    expect(parsed["agentName"]).toBe("Codex CLI");
    await ledger.markCarried("/s.md", "abc");
    const again = JSON.parse(await fs.readFile(path.join(root, "cli", "reads", file ?? ""), "utf8")) as Record<string, unknown>;
    expect(again["agentName"]).toBe("Codex CLI");
    expect(await ledger.get("ws-1", "a.md", "/s.md")).toMatchObject({ versionId: "v1", sha256: "abc" });
  });
});
