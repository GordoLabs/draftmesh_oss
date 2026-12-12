// #1407 Phase 2 (spec D11): `draftmesh ws export` / `ws import` — plain HTTP
// verbs over the hosted /v1 export/import routes, against a fake host.
import * as fsPromises from "node:fs/promises";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { dispatchHostedCommand } from "../src/cli/hosted-dispatch.js";
import { HELP_TEXT, parseCliCommand } from "../src/cli/command.js";
import { formatVerbHelp } from "../src/cli/verbs.js";
import {
  parseWorkspaceArchiveArgs,
  runWorkspaceArchive,
  workspaceArchiveVerb,
  WORKSPACE_EXPORT_HELP,
} from "../src/cli/workspace-archive.js";
import type { WorkspaceArchiveSeams } from "../src/cli/workspace-archive.js";
import type { HostedTarget } from "../src/cli/hosted-mode.js";
import { CLI_USER_AGENT } from "../src/cli/user-agent.js";
import { docErrorBody } from "../src/routes/respond.js";

const PAT = "dm_pat_testtoken123";
import { planWorkspaceArchive, writeWorkspaceArchive } from "@draftmesh/engine/export/workspace-archive";
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4, 5, 0xff]);

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}
type Answer = { status: number; headers?: Record<string, string>; body: Buffer | string };

let server: http.Server | null = null;
let dir = "";

async function fakeHost(answer: (req: Seen) => Answer): Promise<{ origin: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const entry: Seen = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks) };
      seen.push(entry);
      const out = answer(entry);
      res.writeHead(out.status, { "Content-Type": "application/json", ...out.headers });
      res.end(out.body);
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

beforeEach(async () => {
  dir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "dm-ws-archive-"));
});
afterEach(async () => {
  const closing = server;
  server = null;
  if (closing !== null) {
    closing.closeAllConnections();
    await new Promise<void>((resolve) => closing.close(() => resolve()));
  }
  await fsPromises.rm(dir, { recursive: true, force: true });
});

function seams(origin: string, token: string | null = PAT) {
  const logs: string[] = [];
  const warns: string[] = [];
  const target: HostedTarget = { origin, token, source: "env" };
  const s: WorkspaceArchiveSeams = {
    target,
    fetch: (url, init) => fetch(url, init),
    agentName: "Test Agent",
    log: (m) => logs.push(m),
    warn: (m) => warns.push(m),
    unauthorizedHint: () => "HINT",
  };
  return { s, logs, warns };
}

const envelope = (code: string, message: string) => JSON.stringify({ code, action: "x", message, retryable: false });

describe("parseWorkspaceArchiveArgs", () => {
  it("recognises only ws export / ws import", () => {
    expect(workspaceArchiveVerb(["ws", "export", "W", "--out", "a.zip"])).toBe("export");
    expect(workspaceArchiveVerb(["ws", "import", "W"])).toBe("import");
    expect(workspaceArchiveVerb(["ws", "list"])).toBeNull();
    expect(workspaceArchiveVerb(["doc", "export"])).toBeNull();
    // `ws` stays a tool command, so it reaches hosted dispatch.
    expect(parseCliCommand(["ws", "export", "W", "--out", "a.zip", "--version", "v1"])).toBe("tool");
  });

  it("reads the workspace positionally or by --ws, and --out/--from/--version in both spellings", () => {
    expect(parseWorkspaceArchiveArgs(["ws", "export", "W", "--out", "a.zip", "--version=v1"])).toEqual({
      ok: true,
      value: { verb: "export", workspaceId: "W", file: "a.zip", versionId: "v1", json: false },
    });
    expect(parseWorkspaceArchiveArgs(["ws", "import", "--ws", "W", "--from=b.ZIP", "--json"])).toEqual({
      ok: true,
      value: { verb: "import", workspaceId: "W", file: "b.ZIP", versionId: null, json: true },
    });
  });

  it("refuses a missing file flag, a non-.zip file, a missing workspace, the other verb's flag and a stray flag", () => {
    for (const argv of [
      ["ws", "export", "W"],
      ["ws", "import", "W"],
      ["ws", "export", "W", "--out", "a.tar"],
      ["ws", "import", "W", "--from", "a.json"],
      ["ws", "export", "--out", "a.zip"],
      ["ws", "export", "W", "--from", "a.zip"],
      ["ws", "import", "W", "--from", "a.zip", "--version", "v1"],
      ["ws", "export", "W", "--out", "a.zip", "--bogus"],
      ["ws", "export", "W", "X", "--out", "a.zip"],
      ["ws", "export", "W", "--out"],
    ]) {
      const parsed = parseWorkspaceArchiveArgs(argv);
      expect(parsed.ok, argv.join(" ")).toBe(false);
    }
  });
});

describe("runWorkspaceArchive", () => {
  it("export writes the zip's bytes to --out and prints the size and the X-DM-Export headers", async () => {
    const { origin, seen } = await fakeHost(() => ({
      status: 200,
      headers: { "Content-Type": "application/zip", "X-DM-Export-Version": "v42", "X-DM-Export-Files": "7", "X-DM-Export-Omitted": "2" },
      body: ZIP,
    }));
    const out = path.join(dir, "ws.zip");
    const { s, logs, warns } = seams(origin);
    const result = await runWorkspaceArchive(["ws", "export", "W 1", "--out", out, "--version", "v40"], s);
    expect(result.exitCode).toBe(0);
    expect(warns).toEqual([]);
    expect(Buffer.from(await fsPromises.readFile(out))).toEqual(ZIP);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.method).toBe("GET");
    const url = new URL(seen[0]!.url, origin);
    expect(url.pathname).toBe("/v1/workspaces/W%201/export");
    expect(url.searchParams.get("format")).toBe("zip");
    expect(url.searchParams.get("versionId")).toBe("v40");
    expect(seen[0]!.headers["authorization"]).toBe(`Bearer ${PAT}`);
    // #1609: hosted CLI requests carry a draftmesh/<version> User-Agent.
    expect(seen[0]!.headers["user-agent"]).toBe(CLI_USER_AGENT);
    const text = logs.join("\n");
    expect(text).toContain(out);
    expect(text).toContain(`${ZIP.byteLength} bytes`);
    expect(text).toContain("Version: v42");
    expect(text).toContain("Files: 7");
    expect(text).toContain("Omitted: 2");
  });

  it("#1517: export names the files its manifest marks as not importable, in text and in JSON", async () => {
    const files: Record<string, Uint8Array> = {
      "a.md": Buffer.from("# A\n"),
      ...Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`shots/bad-${i}.png`, new Uint8Array([0xef, 0xbf, 0xbd, 0x50, i])])),
    };
    const identity = { workspaceId: "W", workspaceName: "W", versionId: "v9", exportedAt: "2026-11-11T00:00:00.000Z" };
    const plan = planWorkspaceArchive({ ...identity, files: Object.entries(files).map(([p, d]) => ({ path: p, bytes: d.byteLength })) });
    const chunks: Uint8Array[] = [];
    await writeWorkspaceArchive({
      ...identity,
      files: plan.files,
      read: async (p) => files[p]!,
      write: (chunk) => void chunks.push(chunk),
      maxContentBytes: 1024 * 1024,
      judge: (p) => (p.endsWith(".png") ? "invalid_content" : null),
    });
    const zip = Buffer.concat(chunks);
    const { origin } = await fakeHost(() => ({ status: 200, headers: { "Content-Type": "application/zip", "X-DM-Export-Version": "v9", "X-DM-Export-Files": "8", "X-DM-Export-Omitted": "0" }, body: zip }));
    const out = path.join(dir, "marked.zip");
    const text = seams(origin);
    expect((await runWorkspaceArchive(["ws", "export", "W", "--out", out], text.s)).exitCode).toBe(0);
    const printed = text.logs.join("\n");
    expect(printed).toContain("Not importable: 7");
    expect(printed).toContain("shots/bad-0.png (invalid_content)");
    expect(printed).toContain("… and 2 more");
    expect(printed).not.toContain("shots/bad-5.png");

    const asJson = seams(origin);
    expect((await runWorkspaceArchive(["ws", "export", "W", "--out", out, "--json"], asJson.s)).exitCode).toBe(0);
    const parsed = JSON.parse(asJson.logs[0]!) as { notImportable: { path: string; reason: string }[] };
    expect(parsed.notImportable).toHaveLength(7);
    expect(parsed.notImportable[0]).toEqual({ path: "shots/bad-0.png", reason: "invalid_content" });
  });

  it("export at head sends no versionId, and no Authorization when there is no token", async () => {
    const { origin, seen } = await fakeHost(() => ({ status: 200, headers: { "Content-Type": "application/zip", "X-DM-Export-Version": "v1", "X-DM-Export-Files": "1", "X-DM-Export-Omitted": "0" }, body: ZIP }));
    const { s, logs } = seams(origin, null);
    const out = path.join(dir, "head.zip");
    expect((await runWorkspaceArchive(["ws", "export", "W", "--out", out, "--json"], s)).exitCode).toBe(0);
    expect(new URL(seen[0]!.url, origin).searchParams.has("versionId")).toBe(false);
    expect(seen[0]!.headers["authorization"]).toBeUndefined();
    expect(JSON.parse(logs[0]!)).toEqual({ workspaceId: "W", file: out, bytes: ZIP.byteLength, versionId: "v1", files: 1, omitted: 0 });
  });

  it("import posts the file's bytes as application/zip and prints the version, count and each skipped path", async () => {
    const { origin, seen } = await fakeHost(() => ({
      status: 200,
      body: JSON.stringify({
        versionId: "v9",
        imported: ["a.md", "img/b.png"],
        skipped: [
          { path: "../evil.md", reason: "unsafe_path" },
          { path: "big.md", reason: "too_large", detail: "over 5 MB" },
        ],
      }),
    }));
    const from = path.join(dir, "in.zip");
    await fsPromises.writeFile(from, ZIP);
    const { s, logs, warns } = seams(origin);
    const result = await runWorkspaceArchive(["ws", "import", "W", "--from", from], s);
    expect(result.exitCode).toBe(0);
    expect(warns).toEqual([]);
    expect(seen[0]!.method).toBe("POST");
    expect(seen[0]!.url).toBe("/v1/workspaces/W/import");
    expect(seen[0]!.headers["content-type"]).toBe("application/zip");
    expect(seen[0]!.headers["authorization"]).toBe(`Bearer ${PAT}`);
    // Streamed from disk, its length declared so the server can refuse on the header.
    expect(seen[0]!.headers["content-length"]).toBe(String(ZIP.byteLength));
    expect(seen[0]!.headers["transfer-encoding"]).toBeUndefined();
    expect(seen[0]!.body).toEqual(ZIP);
    const text = logs.join("\n");
    expect(text).toContain("Imported 2 file(s)");
    expect(text).toContain("Version: v9");
    expect(text).toContain("../evil.md: unsafe_path");
    expect(text).toContain("big.md: too_large (over 5 MB)");
  });

  it("usage errors exit 2 without a request, an unreadable --from included", async () => {
    const { origin, seen } = await fakeHost(() => ({ status: 500, body: "{}" }));
    for (const argv of [
      ["ws", "export", "W"],
      ["ws", "import", "W", "--from", "notes.txt"],
      ["ws", "import", "W", "--from", path.join(dir, "missing.zip")],
    ]) {
      const { s, warns } = seams(origin);
      expect((await runWorkspaceArchive(argv, s)).exitCode, argv.join(" ")).toBe(2);
      expect(warns.join("\n")).toContain("Usage: draftmesh ws");
    }
    expect(seen).toEqual([]);
  });

  it("a refused export or import exits 1 with the envelope's message, and writes no file", async () => {
    const { origin } = await fakeHost((req) =>
      req.method === "GET"
        ? { status: 404, body: envelope("not_found", "That workspace or document was not found.") }
        : { status: 401, body: envelope("unauthorized", "DraftMesh did not accept this credential.") }
    );
    const out = path.join(dir, "never.zip");
    const exp = seams(origin);
    expect((await runWorkspaceArchive(["ws", "export", "W", "--out", out], exp.s)).exitCode).toBe(1);
    expect(exp.warns.join("\n")).toContain("That workspace or document was not found.");
    await expect(fsPromises.access(out)).rejects.toThrow();
    expect(await fsPromises.readdir(dir)).toEqual([]);

    const from = path.join(dir, "in.zip");
    await fsPromises.writeFile(from, ZIP);
    const imp = seams(origin);
    expect((await runWorkspaceArchive(["ws", "import", "W", "--from", from], imp.s)).exitCode).toBe(1);
    expect(imp.warns.join("\n")).toContain("DraftMesh did not accept this credential. HINT");
  });

  it("#1580: an export refused export_owner_only prints the rule, not \"Not found\", and writes no file", async () => {
    // The body the route really answers: the shared envelope for the code.
    const refused = docErrorBody({ code: "export_owner_only" });
    expect(refused.status).toBe(403);
    const { origin } = await fakeHost(() => ({ status: refused.status, body: JSON.stringify(refused.body) }));
    const out = path.join(dir, "never.zip");
    const exp = seams(origin);
    expect((await runWorkspaceArchive(["ws", "export", "W", "--out", out], exp.s)).exitCode).toBe(1);
    const said = exp.warns.join("\n");
    expect(said).toContain("Only the workspace's owner or an organization admin can export it.");
    expect(said).not.toContain("Not found");
    expect(said).not.toContain("You don't have access to do that");
    expect(await fsPromises.readdir(dir)).toEqual([]);
  });
});

describe("no fixed total deadline: each wait is bounded by progress (#1506)", () => {
  const MiB = 1024 * 1024;

  /** A host whose handler gets the raw request; tracks every socket so afterEach can close it. */
  async function rawHost(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<string> {
    server = http.createServer(handler);
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  it("a large archive is streamed whole, with its length declared, however long it takes", async () => {
    const from = path.join(dir, "big.zip");
    const data = Buffer.alloc(3 * MiB + 17, 7);
    await fsPromises.writeFile(from, data);
    let received = 0;
    let declared: string | undefined;
    const origin = await rawHost((req, res) => {
      declared = req.headers["content-length"];
      // A slow reader: a pause after every chunk, longer in all than the stall window.
      req.on("data", (chunk: Buffer) => {
        received += chunk.byteLength;
        req.pause();
        setTimeout(() => req.resume(), 2);
      });
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ versionId: "v1", imported: ["a.md"], skipped: [] }));
      });
    });
    const { s, warns } = seams(origin);
    s.limits = { stallMs: 400 };
    expect((await runWorkspaceArchive(["ws", "import", "W", "--from", from], s)).exitCode).toBe(0);
    expect(warns).toEqual([]);
    expect(declared).toBe(String(data.byteLength));
    expect(received).toBe(data.byteLength);
  });

  it("an upload the server stops reading is given up after the stall window, and says nothing landed", async () => {
    const from = path.join(dir, "stuck.zip");
    await fsPromises.writeFile(from, Buffer.alloc(64 * MiB, 1));
    const origin = await rawHost((req) => {
      // Reads a little, then nothing more: the socket's buffers fill.
      req.once("data", () => req.pause());
    });
    const { s, warns } = seams(origin);
    s.limits = { stallMs: 300 };
    const t0 = Date.now();
    expect((await runWorkspaceArchive(["ws", "import", "W", "--from", from], s)).exitCode).toBe(1);
    expect(Date.now() - t0).toBeLessThan(10_000);
    const text = warns.join("\n");
    expect(text).toContain("the upload to");
    expect(text).toContain("stalled (nothing sent for 1 s)");
    expect(text).toContain("Nothing was imported.");
    expect(text).not.toContain("may or may not have landed");
  }, 20_000);

  it("a server that takes the whole archive and never answers: the import may or may not have landed", async () => {
    const from = path.join(dir, "silent.zip");
    await fsPromises.writeFile(from, ZIP);
    const origin = await rawHost((req) => {
      req.resume();
    });
    const { s, warns } = seams(origin);
    s.limits = { stallMs: 5_000, importAnswerMs: 300 };
    expect((await runWorkspaceArchive(["ws", "import", "W", "--from", from], s)).exitCode).toBe(1);
    const text = warns.join("\n");
    expect(text).toContain("no answer from");
    expect(text).toContain("of the archive being sent");
    expect(text).toContain("The import may or may not have landed");
  });

  it("a refusal that arrives while the archive is still being sent is reported, and the upload stops", async () => {
    const from = path.join(dir, "refused.zip");
    await fsPromises.writeFile(from, Buffer.alloc(32 * MiB, 2));
    let received = 0;
    const origin = await rawHost((req, res) => {
      req.on("data", (chunk: Buffer) => (received += chunk.byteLength));
      // As the host answers an early refusal: whole, by its length, with the
      // response left open while it reads what is still arriving.
      const answer = Buffer.from(envelope("forbidden", "You can read this workspace but not change it."));
      res.writeHead(403, { "Content-Type": "application/json", "Content-Length": String(answer.byteLength), Connection: "close" });
      res.write(answer);
    });
    const { s, warns } = seams(origin);
    expect((await runWorkspaceArchive(["ws", "import", "W", "--from", from], s)).exitCode).toBe(1);
    expect(warns.join("\n")).toContain("You can read this workspace but not change it.");
    expect(warns.join("\n")).not.toContain("may or may not have landed");
    expect(received).toBeLessThan(32 * MiB);
  });

  it("an export download that stops arriving is given up after the stall window, and leaves no file", async () => {
    const origin = await rawHost((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/zip", "X-DM-Export-Version": "v1" });
      res.write(Buffer.alloc(1024, 3));
      // ...and then nothing, with the response still open.
    });
    const out = path.join(dir, "partial.zip");
    const { s, warns, logs } = seams(origin);
    s.limits = { stallMs: 300 };
    expect((await runWorkspaceArchive(["ws", "export", "W", "--out", out], s)).exitCode).toBe(1);
    expect(warns.join("\n")).toContain("the download stalled (nothing received for 1 s)");
    expect(logs).toEqual([]);
    expect(await fsPromises.readdir(dir)).toEqual([]);
  });

  it("an export that keeps arriving slowly is not cut off, and replaces --out only when whole", async () => {
    const out = path.join(dir, "slow.zip");
    await fsPromises.writeFile(out, "the previous export");
    const origin = await rawHost((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/zip", "X-DM-Export-Version": "v2", "X-DM-Export-Files": "1" });
      let sent = 0;
      const tick = setInterval(() => {
        res.write(Buffer.alloc(1024, 4));
        sent += 1;
        if (sent === 10) {
          clearInterval(tick);
          res.end();
        }
      }, 100);
    });
    const { s, warns } = seams(origin);
    s.limits = { stallMs: 400 };
    const t0 = Date.now();
    expect((await runWorkspaceArchive(["ws", "export", "W", "--out", out], s)).exitCode).toBe(0);
    expect(Date.now() - t0).toBeGreaterThan(800);
    expect(warns).toEqual([]);
    expect(await fsPromises.readFile(out)).toEqual(Buffer.alloc(10 * 1024, 4));
    expect(await fsPromises.readdir(dir)).toEqual(["slow.zip"]);
  });
});

describe("dispatch and help", () => {
  let error: MockInstance<typeof console.error>;
  let log: MockInstance<typeof console.log>;
  const savedExitCode = process.exitCode;
  beforeEach(() => {
    vi.stubEnv("DRAFTMESH_AGENT_NAME", "");
    vi.stubEnv("HTTPS_PROXY", "");
    vi.stubEnv("HTTP_PROXY", "");
    vi.stubEnv("https_proxy", "");
    vi.stubEnv("http_proxy", "");
    error = vi.spyOn(console, "error").mockImplementation(() => {});
    log = vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    error.mockRestore();
    log.mockRestore();
    vi.unstubAllEnvs();
    process.exitCode = savedExitCode;
  });

  it("dispatches ws export over plain HTTP, not the tool runner", async () => {
    const { origin, seen } = await fakeHost(() => ({ status: 200, headers: { "Content-Type": "application/zip", "X-DM-Export-Version": "v3", "X-DM-Export-Files": "4", "X-DM-Export-Omitted": "0" }, body: ZIP }));
    const out = path.join(dir, "d.zip");
    process.exitCode = undefined;
    await dispatchHostedCommand({ kind: "hosted", argv: ["ws", "export", "W", "--out", out], target: { origin, token: PAT, source: "env" } }, "tool");
    expect(process.exitCode).toBe(0);
    expect(seen.map((r) => `${r.method} ${r.url}`)).toEqual(["GET /v1/workspaces/W/export?format=zip"]);
    expect(Buffer.from(await fsPromises.readFile(out))).toEqual(ZIP);
    expect(log.mock.calls.map((c) => String(c[0])).join("\n")).toContain("Files: 4");
  });

  it("prints the verb's help with no site configured, and a usage error exits 2", async () => {
    process.exitCode = undefined;
    await dispatchHostedCommand({ kind: "unconfigured", argv: ["ws", "export", "--help"] }, "tool");
    expect(log).toHaveBeenLastCalledWith(WORKSPACE_EXPORT_HELP);
    expect(process.exitCode).toBeUndefined();
    await dispatchHostedCommand({ kind: "hosted", argv: ["ws", "import", "W"], target: { origin: "https://a.example", token: PAT, source: "env" } }, "tool");
    expect(process.exitCode).toBe(2);
    expect(String(error.mock.calls.at(-1)?.[0])).toContain("--from <file.zip> is required");
  });

  it("lists export and import in the ws group help and the command summary", () => {
    const group = formatVerbHelp(["ws"]) ?? "";
    expect(group).toMatch(/\n {2}export\s/);
    expect(group).toMatch(/\n {2}import\s/);
    expect(group).toContain("  list");
    expect(HELP_TEXT).toContain("export or import a workspace as a zip");
  });
});
