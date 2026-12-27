// Phase 4 (p4-interfaces §4.4): the per-workspace policy cache, the invalid-policy evaluator and the
// VersionBackend reader.

import { describe, expect, it } from "vitest";
import {
  createBackendPolicyReader,
  createInvalidPolicyEvaluator,
  createWorkspacePolicyCache,
} from "../../src/policy/policy-cache.js";
import type { PolicyFileReader } from "../../src/policy/policy-cache.js";
import { POLICY_FILE_PATH } from "../../src/policy/policy-file.js";
import { AGENT_ROLES, DOC_ACTIONS, FLOOR_ACTIONS, HUMAN_ROLES, ROLE_DEFAULTS } from "../../src/policy/types.js";
import type { AgentRole, HumanRole, PolicyPrincipal } from "../../src/policy/types.js";
import type { VersionBackend } from "../../src/version/backend.js";

const member = (role: HumanRole): PolicyPrincipal => ({ kind: "member", id: `m-${role}`, role });
const agent = (role: AgentRole, name = "bot"): PolicyPrincipal => ({ kind: "agent", id: "a-01", name, role });

const RULES = `version: 1
rules:
  - agents: ["bot"]
    actions: { edit: deny }
`;
const OTHER_RULES = `version: 1
rules:
  - agents: ["bot"]
    actions: { edit: human }
`;

/** A reader whose head and file text the test moves, counting every call. */
function fakeReader(initial: { head: string | null; text: string | null }) {
  const state = { ...initial, heads: 0, reads: 0, failHead: false, failRead: false };
  const reader: PolicyFileReader = {
    head: async () => {
      state.heads += 1;
      if (state.failHead) throw new Error("boom");
      return state.head;
    },
    readAt: async (head) => {
      state.reads += 1;
      expect(head).toBe(state.head);
      if (state.failRead) throw new Error("boom");
      return state.text;
    },
  };
  return { state, reader };
}

describe("createWorkspacePolicyCache", () => {
  it("same head: no re-read and the same evaluator", async () => {
    const cache = createWorkspacePolicyCache();
    const { state, reader } = fakeReader({ head: "h1", text: RULES });
    const first = await cache.load("ws", reader);
    expect(first.state).toBe("file");
    expect(first.head).toBe("h1");
    expect(first.text).toBe(RULES);
    expect(first.doc?.rules).toHaveLength(1);
    expect(first.evaluator.evaluate(agent("collaborator"), "edit", "a.md")).toBe("deny");
    const second = await cache.load("ws", reader);
    expect(second.evaluator).toBe(first.evaluator);
    expect(state.heads).toBe(2);
    expect(state.reads).toBe(1);
  });

  it("head moved with the same text: re-read but no recompile (evaluator identity kept)", async () => {
    const cache = createWorkspacePolicyCache();
    const { state, reader } = fakeReader({ head: "h1", text: RULES });
    const first = await cache.load("ws", reader);
    state.head = "h2";
    const second = await cache.load("ws", reader);
    expect(state.reads).toBe(2);
    expect(second.evaluator).toBe(first.evaluator);
    expect(second.head).toBe("h2");
    // The moved head is remembered: a third load at h2 does not read again.
    const third = await cache.load("ws", reader);
    expect(state.reads).toBe(2);
    expect(third.evaluator).toBe(first.evaluator);
  });

  it("changed text: recompiled", async () => {
    const cache = createWorkspacePolicyCache();
    const { state, reader } = fakeReader({ head: "h1", text: RULES });
    const first = await cache.load("ws", reader);
    state.head = "h2";
    state.text = OTHER_RULES;
    const second = await cache.load("ws", reader);
    expect(second.evaluator).not.toBe(first.evaluator);
    expect(second.evaluator.evaluate(agent("collaborator"), "edit", "a.md")).toBe("human_required");
  });

  it("absent file (and empty workspace) → state none with role defaults", async () => {
    const cache = createWorkspacePolicyCache();
    const absent = await cache.load("ws", fakeReader({ head: "h1", text: null }).reader);
    expect(absent.state).toBe("none");
    expect(absent.text).toBeNull();
    expect(absent.error).toBeUndefined();
    expect(absent.evaluator.evaluate(agent("collaborator"), "edit", "a.md")).toBe("allow");

    const { state, reader } = fakeReader({ head: null, text: null });
    const empty = await cache.load("ws-empty", reader);
    expect(empty.state).toBe("none");
    expect(empty.head).toBeNull();
    expect(state.reads).toBe(0);
  });

  it("invalid → agents may only read; members keep their role", async () => {
    const cache = createWorkspacePolicyCache();
    const loaded = await cache.load("ws", fakeReader({ head: "h1", text: "version: 2\nrules: []\n" }).reader);
    expect(loaded.state).toBe("invalid");
    expect(loaded.error).toBe("version: must be 1");
    expect(loaded.text).toBe("version: 2\nrules: []\n");
    expect(loaded.doc).toBeUndefined();
    expect(loaded.evaluator.explain(agent("collaborator"), "edit", "a.md")).toEqual({
      decision: "human_required",
      source: "invalid_policy",
      role: "collaborator",
      policyError: "version: must be 1",
    });
    expect(loaded.evaluator.explain(agent("reviewer"), "read", "a.md")).toEqual({
      decision: "allow",
      source: "role",
      role: "reviewer",
      policyError: "version: must be 1",
    });
    expect(loaded.evaluator.evaluate(member("editor"), "edit", "a.md")).toBe("allow");
  });

  it("a reader that throws → invalid, and the failure is not cached", async () => {
    const cache = createWorkspacePolicyCache();
    const { state, reader } = fakeReader({ head: "h1", text: RULES });
    state.failRead = true;
    const failed = await cache.load("ws", reader);
    expect(failed.state).toBe("invalid");
    expect(failed.error).toBe("the policy file could not be read");
    expect(failed.evaluator.evaluate(agent("collaborator"), "edit", "a.md")).toBe("human_required");
    state.failRead = false;
    expect((await cache.load("ws", reader)).state).toBe("file");

    state.failHead = true;
    const headFailed = await cache.load("ws", reader);
    expect(headFailed.state).toBe("invalid");
    expect(headFailed.error).toBe("the policy file could not be read");
  });

  it("a reader that returns a non-string → invalid", async () => {
    const cache = createWorkspacePolicyCache();
    const reader: PolicyFileReader = { head: async () => "h", readAt: async () => 5 as unknown as string };
    expect((await cache.load("ws", reader)).state).toBe("invalid");
  });

  it("concurrent loads share one flight: one head, one read", async () => {
    const cache = createWorkspacePolicyCache();
    const { state, reader } = fakeReader({ head: "h1", text: RULES });
    const [a, b, c] = await Promise.all([cache.load("ws", reader), cache.load("ws", reader), cache.load("ws", reader)]);
    expect(state.heads).toBe(1);
    expect(state.reads).toBe(1);
    expect(b).toBe(a);
    expect(c).toBe(a);
    // A different workspace is its own flight.
    await Promise.all([cache.load("ws", reader), cache.load("other", reader)]);
    expect(state.heads).toBe(3);
  });

  it("evicts the least recently used workspace past maxEntries", async () => {
    const cache = createWorkspacePolicyCache({ maxEntries: 2 });
    const r1 = fakeReader({ head: "h", text: RULES });
    const r2 = fakeReader({ head: "h", text: RULES });
    const r3 = fakeReader({ head: "h", text: RULES });
    await cache.load("w1", r1.reader);
    await cache.load("w2", r2.reader);
    await cache.load("w1", r1.reader); // w1 is now the most recent
    await cache.load("w3", r3.reader); // evicts w2
    expect(r1.state.reads).toBe(1);
    await cache.load("w1", r1.reader);
    expect(r1.state.reads).toBe(1);
    await cache.load("w2", r2.reader);
    expect(r2.state.reads).toBe(2);
  });

  it("forget drops the entry", async () => {
    const cache = createWorkspacePolicyCache();
    const { state, reader } = fakeReader({ head: "h1", text: RULES });
    const first = await cache.load("ws", reader);
    cache.forget("ws");
    const second = await cache.load("ws", reader);
    expect(state.reads).toBe(2);
    expect(second.evaluator).not.toBe(first.evaluator);
    cache.forget("never-loaded");
  });

  it("forget during a load: that load does not repopulate the cache", async () => {
    const cache = createWorkspacePolicyCache();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let reads = 0;
    const reader: PolicyFileReader = {
      head: async () => "h1",
      readAt: async () => {
        reads += 1;
        if (reads === 1) await gate;
        return RULES;
      },
    };
    const pending = cache.load("ws", reader);
    await new Promise((resolve) => setTimeout(resolve, 0));
    cache.forget("ws");
    release();
    expect((await pending).state).toBe("file");
    await cache.load("ws", reader);
    expect(reads).toBe(2);
  });
});

describe("createInvalidPolicyEvaluator", () => {
  const evaluator = createInvalidPolicyEvaluator("rules[0]: must be an object");

  it("is frozen; path-scoped for agents, never for members (they keep their role defaults)", () => {
    expect(Object.isFrozen(evaluator)).toBe(true);
    for (const role of AGENT_ROLES) expect(evaluator.pathScoped(agent(role))).toBe(true);
    for (const role of ["owner", "editor", "commenter"] as const) expect(evaluator.pathScoped(member(role))).toBe(false);
    expect(evaluator.pathScoped({ kind: "member", id: "m", role: "admin" } as never)).toBe(true);
  });

  it("agents: floor deny, read by role, everything else human_required; every verdict has policyError", () => {
    for (const role of AGENT_ROLES) {
      for (const action of FLOOR_ACTIONS) {
        expect(evaluator.explain(agent(role), action, null)).toEqual({
          decision: "deny",
          source: "floor",
          role,
          policyError: "rules[0]: must be an object",
        });
      }
      for (const action of DOC_ACTIONS) {
        for (const path of [null, "a.md"]) {
          const verdict = evaluator.explain(agent(role), action, path);
          expect(verdict.policyError).toBe("rules[0]: must be an object");
          if (action === "read") {
            expect(verdict).toMatchObject({ decision: ROLE_DEFAULTS[role].read, source: "role", role });
          } else {
            expect(verdict).toMatchObject({ decision: "human_required", source: "invalid_policy", role });
          }
        }
      }
    }
  });

  it("a marker requirement on an agent still reports the invalid policy", () => {
    expect(evaluator.explain(agent("collaborator"), "approve", "a.md", { type: "approval_request", requires: "human" }))
      .toEqual({
        decision: "human_required",
        source: "invalid_policy",
        role: "collaborator",
        policyError: "rules[0]: must be an object",
      });
  });

  it("members: role defaults and the marker step, no policyError", () => {
    for (const role of HUMAN_ROLES) {
      for (const action of [...DOC_ACTIONS, ...FLOOR_ACTIONS]) {
        expect(evaluator.explain(member(role), action, "a.md")).toEqual({
          decision: ROLE_DEFAULTS[role][action],
          source: "role",
          role,
        });
      }
    }
    expect(
      evaluator.explain(member("editor"), "approve", "a.md", { type: "approval_request", requires: "addressee" }),
    ).toEqual({ decision: "deny", source: "marker", role: "editor" });
  });

  it("a member's token only reads until the file is fixed", () => {
    const token = (role: HumanRole): PolicyPrincipal => ({ kind: "member", id: `m-${role}`, role, viaToken: true });
    for (const role of HUMAN_ROLES) {
      for (const action of DOC_ACTIONS) {
        const expected = action === "read" ? ROLE_DEFAULTS[role].read : "human_required";
        expect(evaluator.evaluate(token(role), action, "a.md"), `${role} ${action}`).toBe(expected);
      }
    }
  });

  it("never throws; garbage denies", () => {
    const hostile = new Proxy({}, { get: () => { throw new Error("trap"); } }) as unknown as PolicyPrincipal;
    expect(evaluator.evaluate(hostile, "read", null)).toBe("deny");
    expect(evaluator.evaluate({ kind: "agent" } as unknown as PolicyPrincipal, "read", null)).toBe("deny");
    expect(evaluator.evaluate(agent("collaborator"), "fly" as never, null)).toBe("deny");
    expect(evaluator.evaluate(agent("collaborator"), "edit", 3 as unknown as string)).toBe("deny");
  });

  it("caps the carried error at 300 characters", () => {
    const long = createInvalidPolicyEvaluator("x".repeat(500));
    expect(long.explain(agent("reader"), "edit", null).policyError).toHaveLength(300);
  });
});

describe("createBackendPolicyReader", () => {
  function fakeBackend(files: Record<string, string | Uint8Array>, head: string | null) {
    const calls: { ref: string; path: string }[] = [];
    const backend = {
      head: async (ref?: string) => {
        expect(ref).toBeUndefined();
        return head;
      },
      readFile: async (ref: string, path: string) => {
        calls.push({ ref, path });
        return Object.hasOwn(files, path) ? (files[path] as string | Uint8Array) : null;
      },
    } as unknown as VersionBackend;
    return { backend, calls };
  }

  it("reads the head and the policy file at that head", async () => {
    const { backend, calls } = fakeBackend({ [POLICY_FILE_PATH]: RULES }, "c0ffee");
    const reader = createBackendPolicyReader(backend);
    expect(await reader.head()).toBe("c0ffee");
    expect(await reader.readAt("c0ffee")).toBe(RULES);
    expect(calls).toEqual([{ ref: "c0ffee", path: POLICY_FILE_PATH }]);
  });

  it("null head and an absent file", async () => {
    const reader = createBackendPolicyReader(fakeBackend({}, null).backend);
    expect(await reader.head()).toBeNull();
    expect(await reader.readAt("h")).toBeNull();
  });

  it("decodes bytes as UTF-8", async () => {
    const bytes = new TextEncoder().encode("version: 1\nrules: []\n# café\n");
    const reader = createBackendPolicyReader(fakeBackend({ [POLICY_FILE_PATH]: bytes }, "h").backend);
    expect(await reader.readAt("h")).toBe("version: 1\nrules: []\n# café\n");
  });

  it("invalid UTF-8 throws, which the cache maps to invalid", async () => {
    const bad = new Uint8Array([0x76, 0x3a, 0x20, 0xff, 0xfe, 0x0a]);
    const reader = createBackendPolicyReader(fakeBackend({ [POLICY_FILE_PATH]: bad }, "h").backend);
    await expect(reader.readAt("h")).rejects.toThrow();
    const loaded = await createWorkspacePolicyCache().load("ws", reader);
    expect(loaded.state).toBe("invalid");
    expect(loaded.error).toBe("the policy file could not be read");
  });
});
