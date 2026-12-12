// ---------------------------------------------------------------------------
// The credential tripwire on agent writes into a memory workspace (issue #707,
// spec specs/agent-memory-design.md D3).
//
// What it exists for: an agent that has just read a `.env` or a deploy config
// and helpfully "remembers" the API key as a useful fact, into a folder every
// teammate's agent then reads. It refuses that ONE write. It is a tripwire,
// not data-loss prevention: only credential shapes that are unambiguous by
// construction are matched (a prefix, a fixed length, a labelled field), it
// never scans prose for PII, and people are never scanned — a person pasting
// a key into their own memory is a deliberate act they own.
//
// A hit names the KIND only. The matched text is never returned, logged or
// echoed: the refusal must not become the leak it exists to prevent.
// ---------------------------------------------------------------------------

import type { DocStore } from "./doc-store.js";

export type CredentialKind =
  | "private_key"
  | "aws_access_key"
  | "github_token"
  | "stripe_key"
  | "slack_token"
  | "openai_key"
  | "anthropic_key"
  | "jwt"
  | "bearer_header"
  | "draftmesh_token";

interface CredentialRow {
  kind: CredentialKind;
  re: RegExp;
}

/**
 * First hit wins, so ORDER MATTERS where shapes nest: Stripe (`sk_live_`) and
 * Anthropic (`sk-ant-`) sit before the generic OpenAI `sk-` row, so each is
 * named for what it is. No `g` flag anywhere (`test` with `g` is stateful via
 * `lastIndex`), and no `u` flag (repo rule for regexes over document text).
 */
const CREDENTIAL_TABLE: readonly CredentialRow[] = [
  // An optional trailing " BLOCK" covers PGP's armor
  // ("-----BEGIN PGP PRIVATE KEY BLOCK-----").
  { kind: "private_key", re: /-----BEGIN [A-Z ]*PRIVATE KEY( BLOCK)?-----/ },
  { kind: "aws_access_key", re: /\b(AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { kind: "github_token", re: /\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b/ },
  { kind: "stripe_key", re: /\b(sk|rk)_(live|test)_[A-Za-z0-9]{16,}\b/ },
  { kind: "slack_token", re: /\bxox[abpors]-[A-Za-z0-9-]{10,}\b/ },
  { kind: "anthropic_key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/ },
  // The body must carry a digit AND a letter: a real key is random, while a
  // bare kebab-case phrase ("sk-hynix-memory-chip-supply-chain-report") is
  // prose. The lookaheads scan the same character run the body consumes.
  {
    kind: "openai_key",
    re: /\bsk-(proj-)?(?=[A-Za-z0-9_-]*[0-9])(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{20,}\b/,
  },
  { kind: "jwt", re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/ },
  // A value made only of letter words joined by underscores
  // ("YOUR_ACCESS_TOKEN_HERE", optionally ending a sentence with ".") is a
  // placeholder, not a token. The row is
  // case-insensitive (header names are), so the exclusion is too.
  {
    kind: "bearer_header",
    re: /\bAuthorization:\s*Bearer\s+(?![A-Z]+(?:_[A-Z]+)+\.?(?![A-Za-z0-9._~+\/=-]))[A-Za-z0-9._~+\/=-]{16,}/i,
  },
  // A DraftMesh session/device/agent bearer is 43 base64url characters with
  // NO prefix, so a bare one is indistinguishable from any other random id.
  // Only the LABELLED forms are matched: the 0.3.x local app's credential-file
  // shape (`"token": "…"`), and an
  // environment assignment of a DRAFTMESH_/DM_ *TOKEN variable.
  { kind: "draftmesh_token", re: /"token"\s*:\s*"[A-Za-z0-9_-]{43}"/ },
  // The assignment is matched on the token's SHAPE, not on a placeholder
  // word list: the value must be exactly one 43-character base64url run
  // (optionally quoted), because every DraftMesh session/device/agent token is
  // 32 random bytes base64url-encoded. A template (`<paste-your-token>`,
  // `${VAR}`, `$VAR`, `YOUR_TOKEN_HERE`) misses by shape, and a real token
  // that happens to contain "example" or "xXx" still hits.
  {
    kind: "draftmesh_token",
    re: /\b(DRAFTMESH_[A-Z_]*TOKEN|DM_[A-Z_]*TOKEN)\s*[=:]\s*["']?[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/,
  },
];

/** The first credential shape in `text`, by kind only — never the match. */
export function scanForCredentials(text: string): { kind: CredentialKind } | null {
  for (const row of CREDENTIAL_TABLE) {
    if (row.re.test(text)) return { kind: row.kind };
  }
  return null;
}

export interface CredentialScanOptions {
  /** Told of every refusal (audit `memory.secret_refused`, a metric) — kind and path only. */
  onRefused?: (kind: CredentialKind, path: string) => void;
}

/**
 * Wrap `store` so an AGENT-attributed text save carrying a credential is
 * refused with `memory_secret_detected` (detail: the kind) and never reaches
 * the inner store. A person's save, a binary save and a clean agent save pass
 * through untouched. The host composes this onto a memory workspace's store
 * only (spec D3: `remember`, and `save_doc` under kind `memory`).
 *
 * The scan keys on `body.principalKind === "agent"` and nothing else, so
 * this decorator must sit INSIDE (closer to the store than) whatever stamps
 * the agent author fields onto the body. A host that identifies an agent
 * some other way (the local `DocAccessContext.localAgent`, a session header)
 * must stamp `principalKind: "agent"` before the save reaches this wrapper,
 * or the save goes through unscanned.
 *
 * Only `save` is replaced. Everything else rides the spread by reference —
 * including `sweepReads`, deliberately: the pinned-read seam is honored only
 * while its `readsAs` IS the store's own `read` (./sweep-reads.ts), and this
 * decorator does not replace `read`, so the identity still binds and the seam
 * exposes nothing the wrapped `read` does not. `remove`, `grantCapability`
 * and the other optional members survive the same way (see `remove`'s hazard
 * note in ./doc-store.ts: a delete writes no bytes, so there is nothing here
 * to scan).
 */
export function credentialScanDecorator(store: DocStore, opts: CredentialScanOptions = {}): DocStore {
  return {
    ...store,
    save: async (path, body, principal) => {
      if (body.principalKind === "agent" && typeof body.content === "string") {
        const hit = scanForCredentials(body.content);
        if (hit !== null) {
          try {
            opts.onRefused?.(hit.kind, path);
          } catch {
            // A failing observer must not turn a refusal into a write.
          }
          return { ok: false, error: { code: "memory_secret_detected", detail: hit.kind } };
        }
      }
      return store.save(path, body, principal);
    },
  };
}
