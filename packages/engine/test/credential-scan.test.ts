import { describe, expect, it, vi } from "vitest";
import {
  credentialScanDecorator,
  scanForCredentials,
  type CredentialKind,
} from "../src/docs/credential-scan.js";
import type { DocPrincipal, DocResult, DocStore, ReadResult, SaveDocBody } from "../src/docs/doc-store.js";

// Every fixture is ASSEMBLED at runtime: a literal token shape in test source
// trips secret scanners (GitHub push protection) on the branch itself.
const rep = (ch: string, n: number): string => ch.repeat(n);
const join = (...parts: string[]): string => parts.join("");

const PRIVATE_KEY = join("-----BEGIN ", "RSA PRIVATE", " KEY-----\nMIIEow", rep("A", 40), "\n-----END RSA PRIVATE KEY-----");
const AWS = join("AK", "IA", rep("Q", 16));
const GITHUB = join("gh", "p_", rep("a", 36));
const GITHUB_PAT = join("github", "_pat_", rep("B", 22));
const STRIPE = join("sk", "_live_", rep("c", 24));
const SLACK = join("xo", "xb-", "1234567890-abcdef");
const OPENAI = join("sk", "-proj-", rep("d", 12), "4", rep("k", 11));
const ANTHROPIC = join("sk", "-ant-", "api03-", rep("e", 24));
const JWT = join("ey", "J", rep("h", 12), ".", "ey", "J", rep("p", 12), ".", rep("s", 16));
const BEARER = join("Authorization: ", "Bearer ", rep("f", 32));
const B64URL_43 = "Zq3_Xy7-Lm2Pp9Rr4Tt6Vv8Ww0Yy1Aa5Bb7Cc9Dd0Ee";

describe("scanForCredentials — one positive and one near-miss per row", () => {
  const cases: { kind: CredentialKind; hit: string; miss: string }[] = [
    { kind: "private_key", hit: PRIVATE_KEY, miss: join("-----BEGIN ", "PUBLIC KEY-----") },
    { kind: "aws_access_key", hit: `key id ${AWS} here`, miss: join("AK", "IA", rep("Q", 15)) },
    { kind: "github_token", hit: GITHUB, miss: join("gh", "p_", rep("a", 35)) },
    { kind: "github_token", hit: GITHUB_PAT, miss: join("github", "_pat_", rep("B", 21)) },
    { kind: "stripe_key", hit: STRIPE, miss: join("pk", "_live_", rep("c", 24)) },
    { kind: "slack_token", hit: SLACK, miss: join("xo", "xz-", "1234567890-abcdef") },
    { kind: "openai_key", hit: OPENAI, miss: join("sk", "-", rep("d", 19)) },
    { kind: "anthropic_key", hit: ANTHROPIC, miss: join("sk", "-ant-", rep("e", 12)) },
    { kind: "jwt", hit: JWT, miss: join("ey", "J", rep("h", 12), ".", "ey", "J", rep("p", 12)) },
    { kind: "bearer_header", hit: BEARER, miss: join("Authorization: ", "Bearer ", "short") },
    {
      kind: "draftmesh_token",
      hit: `{"port": 4312, "token": "${B64URL_43}"}`,
      miss: `{"token": "${B64URL_43.slice(0, 42)}"}`,
    },
    {
      kind: "draftmesh_token",
      hit: join("DRAFTMESH_", "AGENT_TOKEN=", rep("t", 43)),
      miss: join("DRAFTMESH_", "AGENT_TOKEN=", rep("t", 42)),
    },
  ];

  for (const c of cases) {
    it(`${c.kind}: hit and near-miss (${c.miss.slice(0, 12)}…)`, () => {
      expect(scanForCredentials(c.hit)).toEqual({ kind: c.kind });
      expect(scanForCredentials(c.miss)).toBeNull();
    });
  }

  it("names Stripe and Anthropic keys for what they are, not as OpenAI", () => {
    expect(scanForCredentials(STRIPE)?.kind).toBe("stripe_key");
    expect(scanForCredentials(ANTHROPIC)?.kind).toBe("anthropic_key");
  });

  it("matches case-insensitively on the bearer header", () => {
    expect(scanForCredentials(join("authorization: ", "bearer ", rep("f", 32)))?.kind).toBe("bearer_header");
  });

  it("DM_*TOKEN assignments count too", () => {
    expect(scanForCredentials(join("DM_", "SESSION_TOKEN: ", rep("z", 43)))?.kind).toBe("draftmesh_token");
  });

  it("returns only the kind — never the matched text", () => {
    const hit = scanForCredentials(`deploy with ${AWS}`);
    expect(hit).toEqual({ kind: "aws_access_key" });
    expect(JSON.stringify(hit)).not.toContain(AWS);
  });

  it("is stable across repeated calls (no stateful g flag)", () => {
    for (let i = 0; i < 4; i += 1) expect(scanForCredentials(GITHUB)?.kind).toBe("github_token");
  });
});

describe("scanForCredentials — issue #707 F17 false positives and misses", () => {
  it("PGP private-key armor (trailing BLOCK) is a private key", () => {
    const pgp = join("-----BEGIN ", "PGP PRIVATE", " KEY BLOCK-----\n", rep("Q", 40));
    expect(scanForCredentials(pgp)?.kind).toBe("private_key");
    expect(scanForCredentials(join("-----BEGIN ", "PGP PUBLIC", " KEY BLOCK-----"))).toBeNull();
  });

  it("an sk- body needs a digit and a letter: kebab prose is not an OpenAI key", () => {
    expect(scanForCredentials(join("sk", "-hynix-memory-chip-supply-chain-report"))).toBeNull();
    expect(scanForCredentials(join("sk", "-", rep("7", 24)))).toBeNull();
    expect(scanForCredentials(join("sk", "-", rep("a", 10), "9", rep("b", 10)))?.kind).toBe("openai_key");
    expect(scanForCredentials(join("sk", "-proj-", rep("x", 10), "3", rep("Y", 10)))?.kind).toBe("openai_key");
  });

  it("a DRAFTMESH_/DM_ *TOKEN placeholder or shell reference is not a token", () => {
    const misses = [
      join("DRAFTMESH_", "AGENT_TOKEN=", "<your-agent-token-goes-here>"),
      join("DRAFTMESH_", "AGENT_TOKEN=", '"<paste the token from settings>"'),
      join("DM_", "SESSION_TOKEN=", "$DRAFTMESH_SESSION_TOKEN_FROM_VAULT"),
      join("DM_", "SESSION_TOKEN=", "${DRAFTMESH_SESSION_TOKEN_VALUE}"),
      join("DRAFTMESH_", "AGENT_TOKEN=", "your_agent_token_goes_here"),
      join("DRAFTMESH_", "AGENT_TOKEN=", "paste-it-here-from-settings"),
      join("DRAFTMESH_", "AGENT_TOKEN: ", "agent_token_here_000000000"),
      join("DRAFTMESH_", "AGENT_TOKEN=", "example-token-value-1234"),
      join("DRAFTMESH_", "AGENT_TOKEN=", rep("x", 24)),
    ];
    for (const text of misses) expect(scanForCredentials(text), text).toBeNull();
    expect(scanForCredentials(join("DRAFTMESH_", "AGENT_TOKEN=", B64URL_43))?.kind).toBe("draftmesh_token");
    expect(scanForCredentials(join("DM_", "SESSION_TOKEN=", '"', B64URL_43, '"'))?.kind).toBe("draftmesh_token");
  });

  it("a real-shaped DRAFTMESH_/DM_ token is refused even when it contains a placeholder word", () => {
    // 43 base64url characters each: the value's shape decides, not its words.
    const realShaped = [
      join("Ab3_", "xXx", rep("Q", 36)),
      join("example", rep("9", 36)),
      join("your", rep("K", 20), "-", rep("m", 18)),
    ];
    for (const value of realShaped) {
      expect(value).toHaveLength(43);
      expect(scanForCredentials(join("DRAFTMESH_", "AGENT_TOKEN=", value))?.kind, value).toBe("draftmesh_token");
      expect(scanForCredentials(join("DM_", "SESSION_TOKEN: ", "'", value, "'"))?.kind, value).toBe("draftmesh_token");
    }
  });

  it("a DRAFTMESH_/DM_ *TOKEN value that is not exactly 43 base64url characters passes", () => {
    const misses = [
      join("DRAFTMESH_", "AGENT_TOKEN=", B64URL_43.slice(0, 42)),
      join("DRAFTMESH_", "AGENT_TOKEN=", B64URL_43, "Z"),
      join("DM_", "SESSION_TOKEN=", '"', B64URL_43, "Z", '"'),
      join("DRAFTMESH_", "AGENT_TOKEN=", "<paste-your-token>"),
      join("DRAFTMESH_", "AGENT_TOKEN=", "${VAR}"),
      join("DRAFTMESH_", "AGENT_TOKEN=", "YOUR_TOKEN_HERE"),
    ];
    for (const text of misses) expect(scanForCredentials(text), text).toBeNull();
  });

  it("an all-caps underscore placeholder after Bearer is not a token", () => {
    expect(scanForCredentials(join("Authorization: ", "Bearer ", "YOUR_ACCESS_TOKEN_HERE"))).toBeNull();
    expect(scanForCredentials(join("Authorization: ", "Bearer ", "YOUR_ACCESS_TOKEN_HERE", "."))).toBeNull();
    expect(scanForCredentials(join("Authorization: ", "Bearer ", "YOUR_ACCESS_TOKEN_2", rep("q", 8)))?.kind)
      .toBe("bearer_header");
    expect(scanForCredentials(join("Authorization: ", "Bearer ", B64URL_43))?.kind).toBe("bearer_header");
  });

  it("AWS's documented example key id is still refused (it is real-shaped)", () => {
    expect(scanForCredentials(join("AK", "IA", "IOSFODNN7", "EXAMPLE"))?.kind).toBe("aws_access_key");
  });
});

describe("scanForCredentials — prose and look-alikes are not credentials", () => {
  const clean = [
    "Rotate the token every 90 days.",
    "The API uses a bearer scheme; the key lives in the vault.",
    "Prefix keys with sk- in examples only.",
    "sk-",
    "Authorization: Bearer",
    "Fixed in commit 30ad0c46e1b2f3a4c5d6e7f8091a2b3c4d5e6f70.",
    B64URL_43,
    `the id is ${B64URL_43} as printed`,
    "DRAFTMESH_BUNDLE_DIR=/abs/path/to/bundle/directory",
    "Set DRAFTMESH_AGENT_TOKEN in the environment (never commit it).",
  ];
  for (const text of clean) {
    it(`clean: ${JSON.stringify(text.slice(0, 40))}`, () => {
      expect(scanForCredentials(text)).toBeNull();
    });
  }
});

// ---------------------------------------------------------------------------
// The decorator
// ---------------------------------------------------------------------------

const PRINCIPAL: DocPrincipal = { principalId: "p1", displayName: "Dana", email: null, principalKind: "user" };

function fakeStore(): { store: DocStore; saves: { path: string; body: SaveDocBody }[] } {
  const saves: { path: string; body: SaveDocBody }[] = [];
  const read = async (_path: string): Promise<DocResult<ReadResult>> => ({ ok: false, error: { code: "not_found" } });
  const remove = async (): Promise<DocResult<{ versionId: string }>> => ({ ok: true, value: { versionId: "vr" } });
  const store = {
    read,
    remove,
    grantCapability: "edit",
    sweepReads: { readsAs: read, open: async () => null },
    async save(path: string, body: SaveDocBody) {
      saves.push({ path, body });
      return { ok: true, value: { versionId: `v${saves.length}` } };
    },
  } as unknown as DocStore;
  return { store, saves };
}

const agentBody = (content: string): SaveDocBody => ({
  content,
  baseVersionId: "",
  author: "Aria",
  principalKind: "agent",
  principalId: "agent-1",
});

describe("credentialScanDecorator", () => {
  it("refuses an agent save carrying a key: typed code, kind in detail, observer told, nothing written", async () => {
    const { store, saves } = fakeStore();
    const onRefused = vi.fn();
    const guarded = credentialScanDecorator(store, { onRefused });
    const result = await guarded.save("memory/deploy/2026-09-30-keys.md", agentBody(`AWS key: ${AWS}`), PRINCIPAL);
    expect(result).toEqual({ ok: false, error: { code: "memory_secret_detected", detail: "aws_access_key" } });
    expect(onRefused).toHaveBeenCalledWith("aws_access_key", "memory/deploy/2026-09-30-keys.md");
    expect(saves).toHaveLength(0);
    expect(JSON.stringify(result)).not.toContain(AWS);
  });

  it("still refuses when the observer throws", async () => {
    const { store, saves } = fakeStore();
    const guarded = credentialScanDecorator(store, {
      onRefused: () => {
        throw new Error("audit down");
      },
    });
    const result = await guarded.save("m.md", agentBody(JWT), PRINCIPAL);
    expect(result.ok).toBe(false);
    expect(saves).toHaveLength(0);
  });

  it("passes a person's save of the same text (people are not scanned)", async () => {
    const { store, saves } = fakeStore();
    const guarded = credentialScanDecorator(store);
    const asUser = await guarded.save("m.md", { content: `AWS key: ${AWS}`, baseVersionId: "" }, PRINCIPAL);
    expect(asUser.ok).toBe(true);
    const explicitUser = await guarded.save(
      "n.md",
      { content: `AWS key: ${AWS}`, baseVersionId: "", principalKind: "user" },
      PRINCIPAL
    );
    expect(explicitUser.ok).toBe(true);
    expect(saves).toHaveLength(2);
  });

  it("passes an agent save of clean text, and an agent binary save", async () => {
    const { store, saves } = fakeStore();
    const guarded = credentialScanDecorator(store);
    expect((await guarded.save("m.md", agentBody("Deploys run no tests."), PRINCIPAL)).ok).toBe(true);
    expect(
      (
        await guarded.save(
          "i.png",
          { contentBase64: "iVBORw0KGgo=", baseVersionId: "", principalKind: "agent", principalId: "a" },
          PRINCIPAL
        )
      ).ok
    ).toBe(true);
    expect(saves.map((s) => s.path)).toEqual(["m.md", "i.png"]);
  });

  it("keeps read, sweepReads (whose readsAs still binds), remove and grantCapability", () => {
    const { store } = fakeStore();
    const guarded = credentialScanDecorator(store);
    expect(guarded.read).toBe(store.read);
    expect(guarded.sweepReads).toBe(store.sweepReads);
    expect(guarded.sweepReads?.readsAs).toBe(guarded.read);
    expect(guarded.remove).toBe(store.remove);
    expect(guarded.grantCapability).toBe("edit");
  });
});
