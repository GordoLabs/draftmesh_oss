import { describe, expect, it } from "vitest";
import * as net from "node:net";
import {
  ALLOWED_FILE,
  ENGINES_NODE,
  FORBIDDEN_CONTENT,
  MAX_FILES,
  REQUIRED_FILES,
  SmokeUsageError,
  TARBALL_BUDGET_BYTES,
  UNPACKED_BUDGET_BYTES,
  agentToken,
  approvalUrl,
  packageViolations,
  parseArgs,
  runningOrigin,
  startStubProxy,
} from "../../scripts/npm-package-smoke.mjs";

// The pure half of the package smoke (Phase 7, p7-interfaces §2): what the
// packed `draftmesh` tarball may hold, the release contract's arguments, and
// the helpers that read the CLI's output. The runtime half (install, start,
// agent, MCP, login, PDF) runs against a real build in
// apps/daemon/test/package-smoke.integration.test.ts. Docker-free, no npm.

const SHA = "0123456789abcdef0123456789abcdef01234567";
// Hosted and private literals, assembled so this file holds none verbatim.
const HOSTED_HOST = "app" + ".draftmesh" + ".com";
const SUPPORT = "support" + "@draftmesh" + ".com";

function manifest(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: "draftmesh",
    version: "1.0.0",
    license: "Apache-2.0",
    type: "module",
    bin: { draftmesh: "bin/draftmesh.js" },
    engines: { node: ENGINES_NODE },
    dependencies: {},
    peerDependencies: { pdfkit: "0.20.2" },
    peerDependenciesMeta: { pdfkit: { optional: true } },
    ...over,
  };
}

type File = { path: string; size: number; text: string };
const file = (path: string, text = "x\n"): File => ({ path, size: text.length, text });

function clean(m: Record<string, unknown> = manifest()): File[] {
  return [
    file("package.json", JSON.stringify(m)),
    file("README.md", "# draftmesh\n"),
    file("LICENSE", "Apache License\n"),
    file("NOTICE", "DraftMesh\n"),
    file("bin/draftmesh.js", 'await import("../draftmesh-cli.mjs");\n'),
    file("draftmesh-cli.mjs", "export {};\n"),
    file("draftmesh-cli-3C45EUXU.mjs", 'const pdf = () => import("pdfkit");\n'),
    file("block-table-worker.mjs", "export {};\n"),
    file("fonts/DejaVuSans.ttf", "\0\0\0"),
    file("fonts/LICENSE", "Bitstream Vera\n"),
    file("fonts/README.md", "# fonts\n"),
    file("web/index.html", '<!doctype html><div id="root"></div>\n'),
    file("web/assets/index-ABC.js", "console.log(1);\n"),
  ];
}

const violations = (files: File[] = clean(), over: { tarballBytes?: number; channel?: string; commit?: string } = {}) =>
  packageViolations({ files, tarballBytes: over.tarballBytes ?? 1000, version: "1.0.0", commit: over.commit, channel: over.channel });

const withManifest = (over: Record<string, unknown>) => violations(clean(manifest(over)));

describe("packageViolations (the packed draftmesh contract)", () => {
  it("passes a minimal valid package, including a pdfkit import() string and the support address in web/", () => {
    const files = clean();
    files.push(file("web/assets/help.js", `const contact = "${SUPPORT}";\n`));
    expect(violations(files)).toEqual([]);
    expect(REQUIRED_FILES).toEqual(expect.arrayContaining(["web/index.html", "fonts/DejaVuSans.ttf", "block-table-worker.mjs", "NOTICE"]));
    expect(FORBIDDEN_CONTENT).not.toContain("pdfkit");
  });

  it("flags an extra source file", () => {
    expect(ALLOWED_FILE.test("src/x.ts")).toBe(false);
    expect(violations([...clean(), file("src/x.ts")])).toContain("not on the allow-list: src/x.ts");
  });

  it.each(["web/a.js.map", "web/bundle-audit.json"])("flags %s", (path) => {
    expect(violations([...clean(), file(path)])).toContain(`not shippable: ${path}`);
  });

  it("flags a missing web/index.html", () => {
    expect(violations(clean().filter((f) => f.path !== "web/index.html"))).toContain("missing: web/index.html");
  });

  it("flags dependencies, a peer without optional meta, scripts, the dm bin and an old engines floor", () => {
    expect(withManifest({ dependencies: { pg: "8" } })).toContain("package.json dependencies is not {}");
    expect(withManifest({ peerDependencies: { pdfkit: "0.20.2", pg: "^8" } })).toContain("package.json peer pg is not optional");
    expect(withManifest({ scripts: { postinstall: "node x.js" } })).toContain("package.json declares scripts");
    expect(withManifest({ optionalDependencies: { esbuild: "1" } })).toContain("package.json declares optionalDependencies");
    expect(withManifest({ bin: { draftmesh: "bin/draftmesh.js", dm: "bin/draftmesh.js" } }).join("\n")).toContain("package.json bin is");
    expect(withManifest({ engines: { node: ">=22" } }).join("\n")).toContain("engines.node");
    expect(withManifest({ license: "MIT" }).join("\n")).toContain("license");
    expect(withManifest({ name: "draftmesh-cli" }).join("\n")).toContain("package.json names");
  });

  it("holds gitHead to --commit, and the version to the channel's shape", () => {
    expect(violations(clean(), { commit: SHA })).toContain(`package.json gitHead (none), expected ${SHA}`);
    expect(violations(clean(manifest({ gitHead: SHA })), { commit: SHA })).toEqual([]);
    expect(violations(clean(), { channel: "latest" })).toEqual([]);
    expect(violations(clean(), { channel: "dev" }).join("\n")).toContain("is not a dev version");
    const dev = "1.0.1-dev.7.g0123456";
    const devFiles = clean(manifest({ version: dev, gitHead: SHA }));
    expect(packageViolations({ files: devFiles, tarballBytes: 1000, version: dev, commit: SHA, channel: "dev" })).toEqual([]);
    expect(packageViolations({ files: devFiles, tarballBytes: 1000, version: dev, channel: "latest" }).join("\n")).toContain("not a stable");
    const otherSha = "f".repeat(40);
    expect(
      packageViolations({ files: clean(manifest({ version: dev, gitHead: otherSha })), tarballBytes: 1000, version: dev, commit: otherSha, channel: "dev" }).join("\n"),
    ).toContain("not the commit");
  });

  it("flags a forbidden string inside a chunk", () => {
    const needle = "compose" + "CloudHost";
    expect(FORBIDDEN_CONTENT).toContain(needle);
    const files = clean();
    files[6] = file("draftmesh-cli-3C45EUXU.mjs", `const x = ${JSON.stringify(needle)};\n`);
    expect(violations(files)).toContain(`draftmesh-cli-3C45EUXU.mjs contains ${JSON.stringify(needle)}`);
  });

  it.each(["guest" + "Link", "BEGIN " + "PRIVATE KEY", "billing_entitlement" + "_required", "draftmesh" + "_storage"])(
    "flags %s in shipped code",
    (needle) => {
      expect(FORBIDDEN_CONTENT).toContain(needle);
      expect(violations([...clean(), file("web/assets/x.js", `"${needle}"`)])).toContain(`web/assets/x.js contains ${JSON.stringify(needle)}`);
    },
  );

  it("flags a hosted hostname in web/x.js, but exempts README.md from every content rule", () => {
    const hostFile = file("web/x.js", `fetch("https://${HOSTED_HOST}/v1");\n`);
    expect(violations([...clean(), hostFile]).join("\n")).toMatch(/web\/x\.js:1 carries hosted-hostname/u);
    const readme = file("README.md", `See https://${HOSTED_HOST} and ${"compose" + "CloudHost"}.\n`);
    expect(violations([readme, ...clean().filter((f) => f.path !== "README.md")])).toEqual([]);
  });

  it("does not flag support@ in web/x.js, but does outside web/", () => {
    expect(violations([...clean(), file("web/x.js", `"${SUPPORT}"`)])).toEqual([]);
    expect(violations([...clean(), file("draftmesh-cli-ZZZ.mjs", `"${SUPPORT}"`)]).join("\n")).toContain("support-address");
  });

  it("allows the organisation name in NOTICE only", () => {
    const org = "Gor" + "do" + "Labs";
    const notice = file("NOTICE", `Copyright 2026 ${org}\n`);
    expect(violations([...clean().filter((f) => f.path !== "NOTICE"), notice])).toEqual([]);
    expect(violations([...clean(), file("fonts/README.md", `${org}\n`)]).join("\n")).toContain("org-name");
  });

  it("flags the tarball, the unpacked size and the file count over budget", () => {
    expect(violations(clean(), { tarballBytes: TARBALL_BUDGET_BYTES + 1 }).join("\n")).toContain("over the");
    const big = clean();
    big[5] = { ...big[5]!, size: UNPACKED_BUDGET_BYTES };
    expect(violations(big).join("\n")).toMatch(/unpacked \d+ bytes, over/u);
    const many = [...clean(), ...Array.from({ length: MAX_FILES }, (_, i) => file(`web/assets/c${i}.js`))];
    expect(violations(many).join("\n")).toContain(`more than ${MAX_FILES}`);
  });
});

describe("output parsers", () => {
  it("runningOrigin reads the start banner", () => {
    expect(runningOrigin("DraftMesh is running at http://127.0.0.1:57331\nWorkspace \"try\"")).toBe("http://127.0.0.1:57331");
    expect(runningOrigin("Starting…")).toBeNull();
  });

  it("agentToken reads the claude mcp add line, and returns null without one", () => {
    const raw = "dm_agt_" + "AbC-def_123456789";
    const out = `Added agent "smoke-bot" (role collaborator). Connect it with:\nclaude mcp add --transport http draftmesh http://127.0.0.1:4400/mcp --header 'Authorization: Bearer ${raw}'\n`;
    expect(agentToken(out)).toBe(raw);
    expect(agentToken(out)).toMatch(/^dm_agt_[A-Za-z0-9_-]+$/u);
    expect(agentToken("Added agent, but no token here.\n")).toBeNull();
  });

  it("approvalUrl reads the login link", () => {
    const link = "http://127.0.0.1:4411/cli/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A5%2Fcallback&state=s&code_challenge=c";
    expect(approvalUrl(`Open this link to approve the sign-in:\n  ${link}\n`)).toBe(link);
    expect(approvalUrl("Waiting…\n")).toBeNull();
  });
});

describe("parseArgs (the release contract)", () => {
  it("accepts the release contract and --with-optional", () => {
    expect(parseArgs(["--version", "1.0.0", "--commit", SHA, "--channel", "latest", "--tgz", "x"])).toMatchObject({
      version: "1.0.0",
      commit: SHA,
      channel: "latest",
      tgz: "x",
      registry: false,
      withOptional: false,
    });
    expect(parseArgs(["--channel", "dev", "--version", "1.0.1-dev.1.g0123456", "--commit", SHA, "--tgz", "x", "--with-optional"]).withOptional).toBe(true);
    expect(parseArgs(["--registry", "--tag", "dev"])).toMatchObject({ registry: true, tag: "dev" });
  });

  it("rejects --expect-mcp-deprecated and other off-contract arguments without exiting", () => {
    expect(() => parseArgs(["--version", "1.0.0", "--channel", "latest", "--tgz", "x", "--expect-mcp-deprecated"])).toThrow(SmokeUsageError);
    expect(() => parseArgs(["--version", "1.0.0", "--commit", "abc", "--channel", "latest", "--tgz", "x"])).toThrow(/40-hex/u);
    expect(() => parseArgs(["--version", "1.0.0", "--channel", "beta", "--tgz", "x"])).toThrow(SmokeUsageError);
    expect(() => parseArgs(["--version", "1.0.0", "--channel", "latest", "--tgz", "x", "--registry"])).toThrow(SmokeUsageError);
    expect(() => parseArgs(["--registry", "--channel", "dev"])).toThrow(SmokeUsageError);
  });
});

describe("startStubProxy", () => {
  it("records the CONNECT host and refuses it", async () => {
    const proxy = await startStubProxy();
    try {
      const { port } = new URL(proxy.url);
      const reply = await new Promise<string>((resolveReply, reject) => {
        const socket = net.connect(Number(port), "127.0.0.1", () => socket.write("CONNECT app.example.com:443 HTTP/1.1\r\nHost: app.example.com:443\r\n\r\n"));
        let data = "";
        socket.on("data", (chunk) => (data += chunk));
        socket.on("end", () => resolveReply(data));
        socket.on("error", reject);
      });
      expect(reply).toMatch(/^HTTP\/1\.1 403/u);
      expect(proxy.connects).toEqual(["app.example.com:443"]);
    } finally {
      await proxy.close();
    }
  });
});
