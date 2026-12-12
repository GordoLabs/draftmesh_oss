import { describe, expect, it } from "vitest";
import {
  HOST_INPUT_PATTERN,
  checkPackageGraph,
  formatViolation,
  isBuiltinSpecifier,
  outputContaining,
  packageOf,
  staticChain,
  staticClosure,
  type MetaImport,
  type MetafileLike,
} from "../bundle-graph.mjs";

const WD = "/repo";
const OUT = "apps/daemon/dist";
const out = (name: string) => `${OUT}/${name}.mjs`;
const abs = (name: string) => `${WD}/${out(name)}`;
const stat = (name: string): MetaImport => ({ path: out(name), kind: "import-statement" });
const dyn = (name: string): MetaImport => ({ path: out(name), kind: "dynamic-import" });
const ext = (spec: string, kind = "import-statement"): MetaImport => ({ path: spec, kind, external: true });

function meta(outputs: Record<string, { imports?: MetaImport[]; inputs?: string[] }>): MetafileLike {
  return {
    outputs: Object.fromEntries(
      Object.entries(outputs).map(([name, o]) => [
        out(name),
        { imports: o.imports ?? [], inputs: Object.fromEntries((o.inputs ?? []).map((i) => [i, { bytesInOutput: 1 }])) },
      ])
    ),
  };
}

const OPTIONAL = ["pg", "pdfkit", "@aws-sdk/client-s3"];

function check(m: MetafileLike, commandChunks: string[] = [], optional: readonly string[] = OPTIONAL) {
  return checkPackageGraph(m, {
    cliEntry: abs("draftmesh-cli"),
    commandChunks: commandChunks.map(abs),
    optional,
    hostInputPattern: HOST_INPUT_PATTERN,
    absWorkingDir: WD,
  });
}

/** Every optional name imported somewhere harmless, so rule 4 stays quiet. */
const allUsed = () => ({ imports: [ext("pg", "dynamic-import"), ext("pdfkit", "dynamic-import"), ext("@aws-sdk/client-s3", "dynamic-import")] });

describe("isBuiltinSpecifier", () => {
  it("accepts node: specifiers and bare builtin names", () => {
    expect(isBuiltinSpecifier("node:sqlite")).toBe(true);
    expect(isBuiltinSpecifier("node:fs")).toBe(true);
    expect(isBuiltinSpecifier("fs")).toBe(true);
    expect(isBuiltinSpecifier("fs/promises")).toBe(true);
  });
  it("rejects packages", () => {
    expect(isBuiltinSpecifier("pg")).toBe(false);
    expect(isBuiltinSpecifier("left-pad")).toBe(false);
  });
});

describe("packageOf", () => {
  it("strips subpaths, keeping a scope", () => {
    expect(packageOf("@scope/name/sub")).toBe("@scope/name");
    expect(packageOf("@aws-sdk/client-s3/dist-es/x")).toBe("@aws-sdk/client-s3");
    expect(packageOf("pg/lib/x")).toBe("pg");
    expect(packageOf("pg")).toBe("pg");
    expect(packageOf("pg-native")).toBe("pg-native");
  });
});

describe("staticClosure / staticChain / outputContaining", () => {
  const m = meta({
    a: { imports: [stat("b"), dyn("d")] },
    b: { imports: [stat("c")] },
    c: { imports: [stat("a")] }, // cycle back to a
    d: { imports: [stat("e")] },
    e: {},
  });

  it("follows import-statement edges only, and a cycle terminates", () => {
    expect([...staticClosure(m, [out("a")])].sort()).toEqual([out("a"), out("b"), out("c")]);
  });
  it("starts from every root", () => {
    expect([...staticClosure(m, [out("a"), out("d")])].sort()).toEqual(["a", "b", "c", "d", "e"].map(out));
  });
  it("chains the shortest static path, or nothing", () => {
    expect(staticChain(m, [out("a")], out("c"))).toEqual([out("a"), out("b"), out("c")]);
    expect(staticChain(m, [out("a")], out("e"))).toEqual([]);
  });
  it("finds the output holding an input by suffix", () => {
    const withInputs = meta({ x: { inputs: ["apps/daemon/src/oss/start.ts"] }, y: { inputs: ["apps/daemon/src/oss/other-start.ts"] } });
    expect(outputContaining(withInputs, "oss/start.ts")).toBe(out("x"));
    expect(outputContaining(withInputs, "oss/missing.ts")).toBeNull();
  });
});

describe("checkPackageGraph", () => {
  it("is clean for a clean graph", () => {
    const m = meta({
      "draftmesh-cli": { imports: [stat("shared"), dyn("start"), ext("node:fs")] },
      shared: {},
      start: { imports: [stat("shared"), dyn("pgchunk")], inputs: ["apps/daemon/src/oss/start.ts"] },
      pgchunk: { imports: [ext("pg"), ext("pdfkit"), ext("@aws-sdk/client-s3/dist-es/x")] },
    });
    expect(check(m, ["start"])).toEqual([]);
  });

  describe("rule 1: static-optional", () => {
    it("flags an optional package imported statically by a chunk in the closure, with a chain from the root", () => {
      const m = meta({
        "draftmesh-cli": { imports: [dyn("start")] },
        start: { imports: [stat("host")] },
        host: { imports: [ext("pdfkit")] },
        other: allUsed(),
      });
      const v = check(m, ["start"]).filter((x) => x.rule === "static-optional");
      expect(v).toHaveLength(1);
      expect(v[0]!.detail).toContain("pdfkit");
      expect(v[0]!.chain).toEqual([abs("start"), abs("host"), "pdfkit"]);
    });

    it("does not flag the same import in a chunk reached only through dynamic-import", () => {
      const m = meta({
        "draftmesh-cli": { imports: [dyn("start")] },
        start: { imports: [dyn("host")] },
        host: { imports: [ext("pdfkit")] },
        other: allUsed(),
      });
      expect(check(m, ["start"])).toEqual([]);
    });

    it("counts a chunk imported statically from one chunk and dynamically from another as static", () => {
      const m = meta({
        "draftmesh-cli": { imports: [dyn("shared"), dyn("start")] },
        start: { imports: [stat("shared")] },
        shared: { imports: [ext("pg")] },
        other: allUsed(),
      });
      const v = check(m, ["start"]);
      expect(v.map((x) => x.rule)).toEqual(["static-optional"]);
      expect(v[0]!.chain).toEqual([abs("start"), abs("shared"), "pg"]);
    });

    it("never flags builtins", () => {
      const m = meta({ "draftmesh-cli": { imports: [ext("node:sqlite"), ext("fs")] }, other: allUsed() });
      expect(check(m)).toEqual([]);
    });
  });

  describe("rule 2: cli-not-light", () => {
    it("flags host code in the CLI entry's static closure", () => {
      const m = meta({
        "draftmesh-cli": { imports: [stat("lib")] },
        lib: { inputs: ["apps/daemon/src/oss/start.ts"] },
        other: allUsed(),
      });
      const v = check(m);
      expect(v.map((x) => x.rule)).toEqual(["cli-not-light"]);
      expect(v[0]!.chain).toEqual([abs("draftmesh-cli"), abs("lib"), "apps/daemon/src/oss/start.ts"]);
    });

    it("allows host code behind a dynamic import", () => {
      const m = meta({
        "draftmesh-cli": { imports: [dyn("start")] },
        start: { inputs: ["apps/daemon/src/oss/start.ts", "packages/stores/fs/src/index.ts"] },
        other: allUsed(),
      });
      expect(check(m, ["start"])).toEqual([]);
    });
  });

  describe("rule 3: unknown-external", () => {
    it("flags a non-builtin external that is not listed, anywhere and of any kind", () => {
      const m = meta({
        "draftmesh-cli": { imports: [dyn("late")] },
        late: { imports: [ext("left-pad", "require-call")] },
        other: allUsed(),
      });
      const v = check(m);
      expect(v.map((x) => x.rule)).toEqual(["unknown-external"]);
      expect(v[0]!.detail).toContain("left-pad");
    });

    it("accepts node:sqlite, fs and listed subpaths; pg-native is not pg", () => {
      const ok = meta({
        "draftmesh-cli": { imports: [ext("node:sqlite"), ext("fs"), dyn("late")] },
        late: { imports: [ext("pg/lib/x", "dynamic-import"), ext("pdfkit", "dynamic-import"), ext("@aws-sdk/client-s3/dist-es/x", "dynamic-import")] },
      });
      expect(check(ok)).toEqual([]);
      const native = meta({ "draftmesh-cli": { imports: [dyn("late")] }, late: { imports: [ext("pg-native", "dynamic-import")] }, other: allUsed() });
      expect(check(native).map((x) => x.detail)).toEqual([expect.stringContaining("pg-native")]);
    });
  });

  describe("rule 4: stale-optional", () => {
    it("flags an optional name no output imports", () => {
      const m = meta({ "draftmesh-cli": { imports: [ext("node:fs")] }, other: { imports: [ext("pg", "dynamic-import")] } });
      const v = check(m, [], ["pg", "pdfkit"]);
      expect(v.map((x) => [x.rule, x.detail])).toEqual([["stale-optional", expect.stringContaining("pdfkit")]]);
    });

    it("never counts a builtin as a use, and builtins are never stale", () => {
      const m = meta({ "draftmesh-cli": { imports: [ext("node:fs")] } });
      expect(check(m, [], [])).toEqual([]);
    });
  });

  it("resolves relative output keys against absWorkingDir to match absolute roots", () => {
    const m = meta({ "draftmesh-cli": { imports: [stat("host")] }, host: { imports: [ext("pdfkit")] } });
    const v = checkPackageGraph(m, {
      cliEntry: abs("draftmesh-cli"),
      commandChunks: [],
      optional: ["pdfkit"],
      hostInputPattern: HOST_INPUT_PATTERN,
      absWorkingDir: WD,
    });
    expect(v.map((x) => x.rule)).toEqual(["static-optional"]);
  });
});

describe("HOST_INPUT_PATTERN", () => {
  it("matches host inputs and not the CLI's own", () => {
    for (const p of ["apps/daemon/src/oss/start.ts", "apps/daemon/src/host/x.ts", "apps/daemon/src/routes/docs.ts", "apps/server/src/a.ts", "packages/stores/s3/src/index.ts"]) {
      expect(HOST_INPUT_PATTERN.test(p), p).toBe(true);
    }
    for (const p of ["apps/daemon/src/cli/dispatch.ts", "packages/engine/src/docs/x.ts"]) {
      expect(HOST_INPUT_PATTERN.test(p), p).toBe(false);
    }
  });
});

describe("formatViolation", () => {
  it("names the rule, the package and the chain", () => {
    const text = formatViolation({ rule: "static-optional", detail: "pdfkit is imported statically", chain: ["a.mjs", "b.mjs", "pdfkit"] });
    expect(text).toContain("static-optional");
    expect(text).toContain("pdfkit");
    expect(text).toContain("a.mjs -> b.mjs -> pdfkit");
  });
});
