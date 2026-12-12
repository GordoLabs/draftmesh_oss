// Phase 4 (p4-interfaces §9.2): no doc-store operation, by anyone, touches the
// workspace policy file. The owner's door is PUT /v1/workspaces/{ws}/policy.

import { beforeEach, describe, expect, it } from "vitest";
import { ulid } from "ulid";
import { createMemoryVersionStore } from "@draftmesh/store-memory";
import type { DocPrincipal, DocResult, DocStore } from "@draftmesh/engine/docs/doc-store";
import { createPolicyEvaluator } from "@draftmesh/engine/policy/evaluate";
import { createBackendDocStore } from "@draftmesh/server/docs/backend-doc-store";
import { resetTipSnapshotCache } from "@draftmesh/server/docs/tip-snapshot-cache";
import { decorateStoreWithPolicy } from "@draftmesh/server/docs/policy-doc-store";
import { POLICY_FILE_OWNER_ONLY } from "@draftmesh/server/docs/doc-access-types";

const OWNER = "01OWNEROWNEROWNEROWNEROWNE";
const BOT = "agent-01aaaaaaaaaaaaaaaaaaaaaaaa";
const DOC = "notes.md";

const dp = (principalId: string, displayName: string): DocPrincipal => ({
  principalId,
  displayName,
  email: null,
  principalKind: "user",
});

beforeEach(() => {
  resetTipSnapshotCache();
});

/** Every inner call is recorded, so a refused op provably never reached the store. */
function harness() {
  const real = createBackendDocStore({
    backend: createMemoryVersionStore().backendFor("t", ulid()),
    maxDocumentBytes: 1_000_000,
    workspaceId: ulid(),
    audit: { record: async () => {}, recordRollback: async () => {} },
    fallbackCommitAuthor: { name: "T", email: "t@draftmesh.local" },
  });
  const calls: string[] = [];
  const inner = new Proxy(real, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver) as unknown;
      if (typeof value !== "function" || key === "read") return value;
      return (...args: unknown[]) => {
        calls.push(String(key));
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  }) as DocStore;
  const owner = decorateStoreWithPolicy(inner, {
    caller: { kind: "member", id: OWNER, role: "owner" },
    callerIds: [OWNER],
    policy: createPolicyEvaluator(),
    actingPrincipal: dp(OWNER, "Olive"),
  });
  const agent = decorateStoreWithPolicy(inner, {
    caller: { kind: "agent", id: BOT, name: "bot", role: "collaborator" },
    callerIds: [BOT],
    policy: createPolicyEvaluator(),
    writePrincipal: dp(BOT, "bot"),
    actingPrincipal: dp(BOT, "bot"),
    writeStamp: { author: "bot", principalKind: "agent", principalId: BOT },
  });
  return { owner, agent, calls };
}

const REFUSED = { ok: false, error: { code: "forbidden", detail: POLICY_FILE_OWNER_ONLY } };

// "NFC variant": the name is all ASCII, so no composed/decomposed spelling differs from it; the
// spellings that matter on a case-insensitive store are case variants and a leading slash.
const SPELLINGS = ["draftmesh.policy.yml", "Draftmesh.Policy.yml", "DRAFTMESH.POLICY.YML", "/draftmesh.policy.yml"];

type Op = (store: DocStore, path: string) => Promise<DocResult<unknown>>;
const bytes = new TextEncoder().encode("version: 1\nrules: []\n");
const OPS: Record<string, Op> = {
  save: (s, p) => s.save(p, { content: "version: 1\n", baseVersionId: "" }, dp(OWNER, "x")),
  rollback: (s, p) => s.rollback(p, "01VERSIONVERSIONVERSIONVER"),
  "rename from": (s, p) => s.rename({ from: p, to: "elsewhere.md", baseVersionId: "" } as never),
  "rename to": (s, p) => s.rename({ from: DOC, to: p, baseVersionId: "" } as never),
  remove: (s, p) => s.remove!(p, ""),
  restoreDeleted: (s, p) => s.restoreDeleted!(p),
  importFiles: (s, p) =>
    s.importFiles!(
      {
        files: [
          { path: "ok.md", bytes: 5, read: async () => new TextEncoder().encode("# ok\n") },
          { path: p, bytes: bytes.length, read: async () => bytes },
        ],
        message: "import",
      },
      dp(OWNER, "x")
    ),
  addMarker: (s, p) =>
    s.addMarker(
      p,
      { baseVersionId: "", type: "comment", anchor: { quote: "", spliceByteOffset: 0 }, payload: { text: "hi" } as never },
      dp(OWNER, "x")
    ),
  patchMarker: (s, p) => s.patchMarker(p, "c-1", { baseVersionId: "", status: "resolved" }, dp(OWNER, "x")),
  decideSuggestion: (s, p) => s.decideSuggestion(p, "c-1", { action: "accept", baseVersionId: "" } as never, dp(OWNER, "x")),
  recordApproval: (s, p) => s.recordApproval(p, { decision: "approved", baseVersionId: "" }, dp(OWNER, "x")),
};

describe("the policy-file guard", () => {
  for (const [name, op] of Object.entries(OPS)) {
    for (const who of ["owner", "agent"] as const) {
      it(`${name} by the ${who} is refused for every spelling, before the store`, async () => {
        const h = harness();
        for (const path of SPELLINGS) {
          expect(await op(h[who], path), `${name} ${path}`).toEqual(REFUSED);
        }
        expect(h.calls).toEqual([]);
      });
    }
  }

  it("a nested file of the same name is not the policy file", async () => {
    const h = harness();
    const result = await h.owner.save("sub/draftmesh.policy.yml", { content: "x\n", baseVersionId: "" }, dp(OWNER, "x"));
    expect(result).not.toEqual(REFUSED);
    expect(h.calls).toEqual(["save"]);
  });

  it("an ordinary document is unaffected", async () => {
    const h = harness();
    const result = await h.owner.save(DOC, { content: "# notes\n", baseVersionId: "" }, dp(OWNER, "x"));
    expect(result.ok, JSON.stringify(result)).toBe(true);
  });
});
