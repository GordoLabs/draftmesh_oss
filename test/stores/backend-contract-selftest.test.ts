// The VersionBackend contract has teeth: deliberately broken decorators over
// a working memory backend make the named case fail with an AssertionError,
// the capability filter and case names hold their invariants, and the
// legacy shim (`test/helpers/version-backend-contract.ts`) still runs every
// case over the old tenant-shaped harness.
import { AssertionError } from "node:assert";
import { describe, expect, it } from "vitest";
import { ulid } from "ulid";
import { createMemoryVersionStore } from "@draftmesh/store-memory";
import type { CommitInput, LogPage, VersionBackend } from "@draftmesh/engine/version/backend";
import {
  ALL_BACKEND_CAPABILITIES,
  backendContractCases,
} from "@draftmesh/engine/version/backend-contract";
import type {
  BackendContractCase,
  BackendContractHarness,
  BackendContractTraits,
} from "@draftmesh/engine/version/backend-contract";
import { versionBackendContractCases } from "../helpers/version-backend-contract.js";
import type { VersionBackendHarness } from "../helpers/version-backend-contract.js";

type Decorate = (backend: VersionBackend) => VersionBackend;

/** Wrap `backend`, replacing `overrides`; every other member is the target's, bound to it. */
function decorate(backend: VersionBackend, overrides: Partial<VersionBackend>): VersionBackend {
  return new Proxy(backend, {
    get(target, prop, receiver) {
      if (Object.hasOwn(overrides, prop)) return (overrides as unknown as Record<string | symbol, unknown>)[prop];
      const value = Reflect.get(target, prop, receiver) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
}

function harness(opts: { wrap?: Decorate; traits?: BackendContractTraits } = {}): BackendContractHarness {
  const store = createMemoryVersionStore();
  const wrap = opts.wrap ?? ((b: VersionBackend) => b);
  return {
    capabilities: ALL_BACKEND_CAPABILITIES,
    ...(opts.traits !== undefined ? { traits: opts.traits } : {}),
    async fresh() {
      const scope = ulid();
      const workspaceId = ulid();
      return { scope, workspaceId, backend: wrap(store.backendFor(scope, workspaceId)) };
    },
    async workspaceIn(scope) {
      const workspaceId = ulid();
      return { workspaceId, backend: wrap(store.backendFor(scope, workspaceId)) };
    },
    async addAlias(scope, workspaceId, legacyOid, commitId) {
      store.addAlias(scope, workspaceId, legacyOid, commitId);
    },
  };
}

function caseNamed(letter: string): BackendContractCase {
  const found = backendContractCases(ALL_BACKEND_CAPABILITIES).find((c) => c.name.startsWith(`${letter}: `));
  if (found === undefined) throw new Error(`no case ${letter}`);
  return found;
}

describe("backend contract self-test — broken backends are caught", () => {
  it("the cases pass on the unbroken memory backend (control)", async () => {
    for (const letter of ["B", "D", "I", "I2"]) await caseNamed(letter).run(harness());
  });

  it("D fails when log() returns entries oldest-first", async () => {
    const wrap: Decorate = (b) =>
      decorate(b, {
        log: async (o?: Parameters<VersionBackend["log"]>[0]): Promise<LogPage> => {
          const page = await b.log(o);
          return { ...page, entries: [...page.entries].reverse() };
        },
      });
    await expect(caseNamed("D").run(harness({ wrap }))).rejects.toBeInstanceOf(AssertionError);
  });

  it("I2 fails when commit ignores expectedDocuments", async () => {
    const wrap: Decorate = (b) =>
      decorate(b, {
        commit: (input: CommitInput) => {
          const { expectedDocuments: _ignored, ...rest } = input;
          return b.commit(rest);
        },
      });
    await expect(caseNamed("I2").run(harness({ wrap }))).rejects.toBeInstanceOf(AssertionError);
  });

  it("I fails when commit ignores expectedHead", async () => {
    const wrap: Decorate = (b) =>
      decorate(b, {
        commit: (input: CommitInput) => {
          const { expectedHead: _ignored, ...rest } = input;
          return b.commit(rest);
        },
      });
    await expect(caseNamed("I").run(harness({ wrap }))).rejects.toBeInstanceOf(AssertionError);
  });

  it("the idPattern trait is enforced: 40-hex ids fail B on the memory backend (ULIDs)", async () => {
    const h = harness({ traits: { idPattern: /^[0-9a-f]{40}$/ } });
    await expect(caseNamed("B").run(h)).rejects.toBeInstanceOf(AssertionError);
  });
});

describe("backend contract self-test — case set invariants", () => {
  it("with no capabilities, only core cases are returned", () => {
    const core = backendContractCases(new Set());
    expect(core.length).toBeGreaterThan(0);
    expect(core.filter((c) => c.suite !== "core")).toEqual([]);
  });

  it("each capability adds only its own suite", () => {
    const coreCount = backendContractCases(new Set()).length;
    for (const cap of ALL_BACKEND_CAPABILITIES) {
      const cases = backendContractCases(new Set([cap]));
      expect(cases.filter((c) => c.suite !== "core" && c.suite !== cap)).toEqual([]);
      expect(cases.length, cap).toBeGreaterThan(coreCount);
    }
  });

  it("every case name is unique and none of the cut purge cases remain", () => {
    const names = backendContractCases(ALL_BACKEND_CAPABILITIES).map((c) => c.name);
    expect(new Set(names).size).toBe(names.length);
    for (const cut of ["E6", "E7", "E8", "E9", "I3"]) {
      expect(names.filter((n) => n.startsWith(cut))).toEqual([]);
    }
    expect(names.filter((n) => /purge/i.test(n))).toEqual([]);
  });
});

describe("legacy shim — versionBackendContractCases over the tenant-shaped harness", () => {
  const store = createMemoryVersionStore();
  const legacy: VersionBackendHarness = {
    async fresh() {
      const tenantId = ulid();
      const workspaceId = ulid();
      return { tenantId, workspaceId, backend: store.backendFor(tenantId, workspaceId) };
    },
    async workspaceIn(tenantId) {
      const workspaceId = ulid();
      return { workspaceId, backend: store.backendFor(tenantId, workspaceId) };
    },
    async addAlias(tenantId, workspaceId, legacyOid, commitId) {
      store.addAlias(tenantId, workspaceId, legacyOid, commitId);
    },
  };
  it("runs every case (ALL capabilities)", () => {
    expect(versionBackendContractCases().map((c) => c.name)).toEqual(
      backendContractCases(ALL_BACKEND_CAPABILITIES).map((c) => c.name)
    );
  });
  for (const c of versionBackendContractCases()) it(c.name, () => c.run(legacy));
});

describe("dockerAvailable", () => {
  it("answers a boolean, never throws, and is memoised per process", async () => {
    const { dockerAvailable } = await import("../helpers/docker.js");
    const first = dockerAvailable();
    expect(dockerAvailable()).toBe(first);
    expect(typeof (await first)).toBe("boolean");
  }, 10_000);
});
