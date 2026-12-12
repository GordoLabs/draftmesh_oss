// docs/adapters.md against HEAD: every `// from <path>` excerpt is verbatim
// (whitespace-collapsed) in that file, the required-method list and count match
// the VersionBackend interface, every capability named is a BackendCapability,
// the named exports exist, commands name real test files, relative links
// resolve, and no hosted identifier appears. Docker-free.

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { describe, expect, it } from "vitest";
import {
  REPO_ROOT,
  fencedBlocks,
  hostedIdentifierFindings,
  readRepoFile,
  relativeLinks,
} from "../helpers/doc-claims.js";

const DOC = "docs/adapters.md";
const doc = readRepoFile(DOC);
const BACKEND = "packages/engine/src/version/backend.ts";
const CONTRACT = "packages/engine/src/version/backend-contract.ts";

const collapse = (s: string): string => s.replace(/\s+/g, " ").trim();

/** Text of the doc section that starts at the first heading containing `title`, up to the next heading of the same or higher level. */
function section(md: string, title: string): string {
  const lines = md.split("\n");
  const start = lines.findIndex((l) => /^#{1,6} /.test(l) && l.includes(title));
  if (start < 0) throw new Error(`no section "${title}" in ${DOC}`);
  const level = /^(#+)/.exec(lines[start]!)![1]!.length;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const m = /^(#+) /.exec(lines[i]!);
    if (m && m[1]!.length <= level) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

/** First-column backticked identifiers of the markdown table rows in `text` (the yes/no field table excluded). */
function tableKeys(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split("\n")) {
    const m = /^\|\s*`([^`]+)`\s*\|\s*([^|]*?)\s*\|/.exec(line);
    if (m && m[2] !== "yes" && m[2] !== "no") out.push(m[1]!);
  }
  return out;
}

/** Required (non-`?`) members of `export interface <name> {` in `src`, read up to the first line that is exactly `}`. */
function interfaceMembers(src: string, name: string): { required: string[]; optional: string[] } {
  const lines = src.split("\n");
  const start = lines.findIndex((l) => l.startsWith(`export interface ${name} {`));
  if (start < 0) throw new Error(`interface ${name} not found`);
  const required: string[] = [];
  const optional: string[] = [];
  for (let i = start + 1; i < lines.length && lines[i] !== "}"; i++) {
    const m = /^ {2}(\w+)(\?)?[(:]/.exec(lines[i]!);
    if (!m) continue;
    (m[2] === "?" ? optional : required).push(m[1]!);
  }
  return { required, optional };
}

/** The string members of `export type <name> = | "a" | "b" ...;` in `src`. */
function unionMembers(src: string, name: string): string[] {
  const at = src.indexOf(`export type ${name} =`);
  if (at < 0) throw new Error(`type ${name} not found`);
  const body = src.slice(at, src.indexOf(";", src.indexOf("\n", at) + 1) + 1);
  // Only the quoted alternatives: strip line comments first.
  const code = body.replace(/\/\/[^\n]*/g, "");
  return [...code.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
}

const NUMBER_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
};

// ---------------------------------------------------------------------------

describe("docs/adapters.md excerpts", () => {
  const excerpts = fencedBlocks(doc, "ts").filter((b) => /^\s*\/\/ from \S+/.test(b.body));

  it("has excerpts from the interface, the memory store, its contract run and the wiring", () => {
    const sources = new Set(excerpts.map((b) => /^\s*\/\/ from (\S+)/.exec(b.body)![1]));
    for (const want of [
      BACKEND,
      "packages/stores/memory/src/memory-version-backend.ts",
      "test/stores/memory.contract.test.ts",
      "packages/stores/kit/src/adapter.ts",
      "apps/daemon/src/oss/store-url.ts",
      "apps/daemon/src/oss/store-loaders.ts",
    ]) {
      expect(sources.has(want), want).toBe(true);
    }
  });

  for (const block of fencedBlocks(doc, "ts").filter((b) => /^\s*\/\/ from \S+/.test(b.body))) {
    const [first, ...rest] = block.body.split("\n");
    const path = /\/\/ from (\S+)/.exec(first!)![1]!;
    it(`line ${block.line}: excerpt is verbatim in ${path}`, () => {
      expect(existsSync(join(REPO_ROOT, path)), `${path} exists`).toBe(true);
      const body = collapse(rest.join("\n"));
      expect(body.length).toBeGreaterThan(0);
      expect(collapse(readRepoFile(path)).includes(body), `excerpt at ${DOC}:${block.line}`).toBe(true);
    });
  }
});

describe("docs/adapters.md method claims", () => {
  const { required, optional } = interfaceMembers(readRepoFile(BACKEND), "VersionBackend");
  const listed = tableKeys(section(doc, "Contract 1: VersionBackend").split("### ")[0]!);

  it("parses the interface: required and optional members both found", () => {
    expect(required.length).toBeGreaterThan(0);
    expect(optional).toContain("stageBlob");
    expect(required).not.toContain("stageBlob");
  });

  it("lists exactly the required members of VersionBackend", () => {
    expect(listed.length).toBeGreaterThan(0);
    expect([...listed].sort()).toEqual([...required].sort());
  });

  it("states the required-method count that HEAD has", () => {
    const m = /\b(\w+) required methods\b/i.exec(doc);
    expect(m, "the doc states a count").not.toBeNull();
    const word = m![1]!.toLowerCase();
    const n = NUMBER_WORDS[word] ?? Number(word);
    expect(n).toBe(required.length);
  });

  it("lists every CommitInput field with whether it is required", () => {
    const fields = interfaceMembers(readRepoFile(BACKEND), "CommitInput");
    expect(fields.required.length).toBeGreaterThan(0);
    const rows: Array<[string, string]> = [];
    for (const line of section(doc, "Contract 1: VersionBackend").split("### ")[0]!.split("\n")) {
      const m = /^\|\s*`(\w+)`\s*\|\s*(yes|no)\s*\|/.exec(line);
      if (m) rows.push([m[1]!, m[2]!]);
    }
    expect(rows.filter(([, r]) => r === "yes").map(([f]) => f).sort()).toEqual([...fields.required].sort());
    expect(rows.filter(([, r]) => r === "no").map(([f]) => f).sort()).toEqual([...fields.optional].sort());
  });

  it("shows a signature excerpt for every required method", () => {
    const shown = fencedBlocks(doc, "ts")
      .filter((b) => b.body.startsWith(`// from ${BACKEND}`))
      .map((b) => b.body);
    for (const name of required) {
      expect(shown.some((b) => new RegExp(`^ {2}${name}\\(`, "m").test(b)), name).toBe(true);
    }
  });
});

describe("docs/adapters.md capabilities", () => {
  const source = unionMembers(readRepoFile(CONTRACT), "BackendCapability");
  const table = tableKeys(section(doc, "Capabilities and traits"));

  it("parses BackendCapability", () => {
    expect(source).toContain("tombstones");
    expect(source).not.toContain("core");
  });

  it("the capability table names every BackendCapability member and nothing else", () => {
    expect(table.length).toBeGreaterThan(0);
    expect([...table].sort()).toEqual([...source].sort());
  });

  it("every capability in a Set<BackendCapability> template is a member", () => {
    const named: string[] = [];
    for (const b of fencedBlocks(doc, "ts")) {
      for (const m of b.body.matchAll(/new Set<BackendCapability>\(\[([^\]]*)\]\)/g)) {
        named.push(...[...m[1]!.matchAll(/"([^"]+)"/g)].map((x) => x[1]!));
      }
    }
    expect(named.length).toBeGreaterThan(0);
    for (const c of named) expect(source, c).toContain(c);
  });
});

describe("docs/adapters.md named exports", () => {
  const exportsByModule: Array<{ symbol: string; docPath: string; load: () => Promise<unknown> }> = [
    { symbol: "backendContractCases", docPath: CONTRACT, load: () => import("../../packages/engine/src/version/backend-contract.js") },
    { symbol: "docStoreContractCases", docPath: "packages/engine/src/docs/doc-store-contract.ts", load: () => import("../../packages/engine/src/docs/doc-store-contract.js") },
    { symbol: "docStoreAssetContractCases", docPath: "packages/engine/src/docs/doc-store-contract.ts", load: () => import("../../packages/engine/src/docs/doc-store-contract.js") },
    { symbol: "createBackendDocStore", docPath: "apps/server/src/docs/backend-doc-store.ts", load: () => import("../../apps/server/src/docs/backend-doc-store.js") },
    { symbol: "describeStoreContracts", docPath: "test/helpers/store-contracts.ts", load: () => import("../helpers/store-contracts.js") },
    { symbol: "createMemoryVersionStore", docPath: "packages/stores/memory/src/memory-version-backend.ts", load: () => import("../../packages/stores/memory/src/memory-version-backend.js") },
    { symbol: "createCommitGraphBackend", docPath: "packages/stores/kit/src/commit-graph.ts", load: () => import("../../packages/stores/kit/src/commit-graph.js") },
    { symbol: "parseStoreUrl", docPath: "apps/daemon/src/oss/store-url.ts", load: () => import("../../apps/daemon/src/oss/store-url.js") },
    { symbol: "createStoreRegistry", docPath: "apps/daemon/src/oss/store-url.ts", load: () => import("../../apps/daemon/src/oss/store-url.js") },
    { symbol: "maskStoreUrl", docPath: "apps/daemon/src/oss/store-url.ts", load: () => import("../../apps/daemon/src/oss/store-url.js") },
    { symbol: "storeLoaders", docPath: "apps/daemon/src/oss/store-loaders.ts", load: () => import("../../apps/daemon/src/oss/store-loaders.js") },
    { symbol: "importOptional", docPath: "packages/platform/src/optional-module.ts", load: () => import("../../packages/platform/src/optional-module.js") },
  ];

  for (const { symbol, docPath, load } of exportsByModule) {
    it(`${symbol} is a function exported from ${docPath}, and the doc names both`, async () => {
      expect(doc.includes(symbol), `doc names ${symbol}`).toBe(true);
      expect(doc.includes(docPath), `doc names ${docPath}`).toBe(true);
      const mod = (await load()) as Record<string, unknown>;
      expect(typeof mod[symbol]).toBe("function");
    });
  }

  it("ALL_BACKEND_CAPABILITIES is every BackendCapability", async () => {
    const mod = await import("../../packages/engine/src/version/backend-contract.js");
    expect([...mod.ALL_BACKEND_CAPABILITIES].sort()).toEqual(unionMembers(readRepoFile(CONTRACT), "BackendCapability").sort());
  });
});

describe("docs/adapters.md commands and links", () => {
  const tracked = new Set(
    execFileSync("git", ["ls-files", "-co", "--exclude-standard"], { cwd: REPO_ROOT, encoding: "utf8" })
      .split("\n")
      .filter((l) => l !== ""),
  );

  it("each `npx vitest run <path>` names a tracked file (templates excepted)", () => {
    const paths = [...doc.matchAll(/npx vitest run (\S+)/g)].map((m) => m[1]!.replace(/`$/, ""));
    expect(paths.length).toBeGreaterThan(0);
    const concrete = paths.filter((p) => !/<[^>]+>/.test(p));
    expect(concrete.length).toBeGreaterThan(0);
    for (const p of concrete) expect(tracked.has(p), p).toBe(true);
  });

  it("relative links resolve from docs/", () => {
    const links = relativeLinks(doc);
    expect(links.length).toBeGreaterThan(0);
    for (const l of links) {
      const target = normalize(join(dirname(DOC), l));
      expect(existsSync(join(REPO_ROOT, target)), `${l} -> ${target}`).toBe(true);
    }
  });

  it("has no hosted hostname, address or other internal identifier", () => {
    expect(hostedIdentifierFindings(DOC, doc)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The claims table: each prose claim, the doc text that makes it, and the source fact behind it.

/** Does `git grep` find `needle` in tracked or untracked files under `dir`? Throws on any git error but "no match". */
function gitGrepFinds(needle: string, dir: string): boolean {
  try {
    execFileSync("git", ["grep", "--untracked", "-l", "-F", needle, "--", dir], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return true;
  } catch (err) {
    if ((err as { status?: number }).status === 1) return false; // git grep: 1 = no match
    throw err;
  }
}

interface Claim {
  claim: string;
  /** Text in docs/adapters.md that states the claim (compared whitespace-collapsed). */
  inDoc: string | RegExp;
  /** Source file and the literal that backs it. */
  file: string;
  holds: (src: string) => boolean;
}

const CLAIMS: Claim[] = [
  {
    claim: "there is no third-party plugin loading: StoreLoaders has exactly four members",
    inDoc: "There is no third-party plugin loading",
    file: "apps/daemon/src/oss/store-url.ts",
    holds: (src) => {
      const m = /export interface StoreLoaders \{([^}]*)\}/.exec(src);
      if (!m) return false;
      const keys = [...m[1]!.matchAll(/^\s*(\w+)\(\)/gm)].map((x) => x[1]).sort();
      return JSON.stringify(keys) === JSON.stringify(["fs", "github", "postgres", "s3"]);
    },
  },
  {
    claim: "the registry takes loaders only from DEFAULT_LOADERS and the host's literal loaders",
    inDoc: "The set of schemes is fixed in source",
    file: "apps/daemon/src/oss/store-url.ts",
    holds: (src) => src.includes("const loaders: StoreLoaders = { ...DEFAULT_LOADERS, ...opts.loaders };"),
  },
  {
    claim: "the StoreUrl union is closed over temp, file, s3, github, postgres",
    inDoc: "The schemes are `temp`, `file`, `s3`,\n   `github` and `postgres`",
    file: "apps/daemon/src/oss/types.ts",
    holds: (src) => {
      const at = src.indexOf("export type StoreUrl =");
      const body = src.slice(at, src.indexOf("export type StoreScheme", at));
      const schemes = [...body.matchAll(/scheme: "(\w+)"/g)].map((m) => m[1]).sort();
      return JSON.stringify(schemes) === JSON.stringify(["file", "github", "postgres", "s3", "temp"]);
    },
  },
  {
    claim: "a path-less temp: workspace is served by the memory store, not a loader",
    inDoc: "A path-less `temp:` skips the loader and uses the memory store",
    file: "apps/daemon/src/oss/store-url.ts",
    holds: (src) => src.includes('if (url.scheme === "temp" && !url.path) return memoryStore().backendFor('),
  },
  {
    claim: "the host passes literal loaders to the registry",
    inDoc: "`storeLoaders()` in",
    file: "apps/daemon/src/oss/compose-oss-host.ts",
    holds: (src) => src.includes("loaders: storeLoaders(),"),
  },
  {
    claim: "restore and the deleted list exist only over a backend with tombstones",
    inDoc: "installs `restoreDeleted` and `listDeleted` only when the\n  backend has `tombstones`",
    file: "apps/server/src/docs/backend-doc-store.ts",
    holds: (src) =>
      src.includes("const tombstonesOf = backend.tombstones?.bind(backend);") &&
      src.includes("store.restoreDeleted = async"),
  },
  {
    claim: "describeStoreContracts sets documentDeletedReason iff tombstones is declared",
    inDoc: "`describeStoreContracts` sets `documentDeletedReason` exactly when you declare",
    file: "test/helpers/store-contracts.ts",
    holds: (src) => src.includes('const documentDeletedReason = target.capabilities.has("tombstones");'),
  },
  {
    claim: "describeStoreContracts supplies no walledReader",
    inDoc: "`describeStoreContracts` does not supply one",
    file: "test/helpers/store-contracts.ts",
    holds: (src) => !src.includes("walledReader"),
  },
  {
    claim: "delete cases return early on a store without remove/restoreDeleted/listDeleted",
    inDoc: 'The delete cases marked "(when implemented)" return early',
    file: "packages/engine/src/docs/doc-store-contract.ts",
    holds: (src) =>
      src.includes("if (remove === undefined || restoreDeleted === undefined || listDeleted === undefined) return null;"),
  },
  {
    claim: "no store at HEAD uses skipDocStoreCases",
    inDoc: "None of the stores in this repository uses it.",
    file: "test/stores/memory.contract.test.ts",
    holds: () => !gitGrepFinds("skipDocStoreCases", "test/stores") && !gitGrepFinds("skipDocStoreCases", "packages/stores"),
  },
  {
    claim: "the core suite plus declared capability suites is what backendContractCases returns",
    inDoc: "`backendContractCases(capabilities)` adds those suites to the core",
    file: CONTRACT,
    holds: (src) => src.includes('return CASES.filter((c) => c.suite === "core" || capabilities.has(c.suite));'),
  },
  {
    claim: "the memory store's contract run declares every capability",
    inDoc: "Both contracts run over the memory store with every capability",
    file: "test/stores/memory.contract.test.ts",
    holds: (src) => src.includes("capabilities: ALL_BACKEND_CAPABILITIES,"),
  },
  {
    claim: "the memory backend lacks disabledPaths",
    inDoc: "but `disabledPaths` is not",
    file: "packages/stores/memory/src/memory-version-backend.ts",
    holds: (src) => !src.includes("disabledPaths"),
  },
  {
    claim: "fs and s3 are commit-graph layers",
    inDoc: "The `fs` and `s3` stores are each a layer plus hooks",
    file: "packages/stores/kit/src/commit-graph.ts",
    holds: (src) =>
      src.includes("The fs and s3 stores are each a layer plus") &&
      gitGrepFinds("createCommitGraphBackend", "packages/stores/fs/src") &&
      gitGrepFinds("createCommitGraphBackend", "packages/stores/s3/src"),
  },
  {
    claim: "the memory and Postgres stores implement VersionBackend directly",
    inDoc: "as the memory store and the Postgres store do",
    file: "packages/stores/memory/src/memory-version-backend.ts",
    holds: () =>
      !gitGrepFinds("createCommitGraphBackend", "packages/stores/memory/src") &&
      !gitGrepFinds("createCommitGraphBackend", "packages/stores/postgres/src"),
  },
  {
    claim: "a new scheme also needs a WorkspaceStorageKind member",
    inDoc: "a new member of `WorkspaceStorageKind`",
    file: "packages/contracts/src/daemon-api.ts",
    holds: (src) => src.includes('export type WorkspaceStorageKind = "temp" | "file" | "s3" | "github" | "postgres";'),
  },
  {
    claim: "the heavy SDKs of the S3 and Postgres stores are optional packages",
    inDoc: "add the SDK\n  to `OPTIONAL_PACKAGES`",
    file: "apps/daemon/optional-packages.mjs",
    holds: (src) => src.includes('name: "pg"') && src.includes('name: "@aws-sdk/client-s3"'),
  },
  {
    claim: "Docker tests gate on dockerAvailable from test/helpers/docker.ts",
    inDoc: 'import { dockerAvailable } from "../helpers/docker.js";',
    file: "test/helpers/docker.ts",
    holds: (src) => src.includes("export function dockerAvailable(): Promise<boolean>"),
  },
  {
    claim: "new packages live under packages/stores/* in the pnpm workspace",
    inDoc: "The pnpm workspace already includes `packages/stores/*`",
    file: "pnpm-workspace.yaml",
    holds: (src) => src.includes('"packages/stores/*"'),
  },
];

describe("docs/adapters.md claims table", () => {
  for (const c of CLAIMS) {
    it(c.claim, () => {
      if (typeof c.inDoc === "string") expect(collapse(doc).includes(collapse(c.inDoc)), `doc states: ${c.inDoc}`).toBe(true);
      else expect(c.inDoc.test(doc)).toBe(true);
      expect(c.holds(readRepoFile(c.file)), `${c.file} backs it`).toBe(true);
    });
  }
});
