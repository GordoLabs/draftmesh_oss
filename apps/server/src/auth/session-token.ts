/**
 * Session bearer-token utilities.
 *
 * A session token is 32 cryptographically random bytes encoded as base64url.
 * The plaintext token is returned to the client exactly once (at creation);
 * only its SHA-256 hex digest is persisted in the database, so a database
 * leak does not expose bearer credentials.
 *
 * Sessions always carry a non-null future expiry calculated from
 * DEFAULT_SESSION_TTL_MS at the moment of creation.
 *
 * This module is intentionally pure — no database imports.
 */

import { randomBytes, createHash } from "node:crypto";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** 30 days in milliseconds. */
export const DEFAULT_SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 30;

/**
 * Default lifetime of a registered agent's credential: 1 year (AGENT-003 open
 * question, resolved to "long-lived until revoked, expiry is the backstop").
 *
 * The GUARANTEE is revocation — an admin revoking or rotating an agent kills
 * every outstanding token on the next lookup, immediately. This TTL exists so
 * a credential that is forgotten rather than revoked still ages out, and so
 * `session.expires_at` stays NOT NULL (the one gate every session credential
 * passes through rejects a null/past expiry, and making it nullable for
 * "non-expiring" would ripple into that gate for no security gain).
 *
 * Configurable per deployment via AgentsServiceOptions.credentialTtlMs.
 */
export const DEFAULT_AGENT_CREDENTIAL_TTL_MS = 1000 * 60 * 60 * 24 * 365;

/** Default personal API-token lifetime: 90 days. */
export const DEFAULT_API_TOKEN_TTL_MS = 1000 * 60 * 60 * 24 * 90;

// ---------------------------------------------------------------------------
// Token generation
// ---------------------------------------------------------------------------

/**
 * Generate a new plaintext session bearer token.
 * Returns 32 random bytes encoded as base64url (no padding, URL-safe).
 * This is the value handed to the client — it must NOT be persisted as-is.
 */
export function mintSessionToken(): string {
  return randomBytes(32).toString("base64url");
}

/** Mint a personal API token with an ingress-dispatchable prefix. */
export function mintApiToken(): string {
  return `dm_pat_${mintSessionToken()}`;
}

/** Mint a registered-agent token accepted by the phase-2 REST door. */
export function mintAgentToken(): string {
  return `dm_agt_${mintSessionToken()}`;
}

// ---------------------------------------------------------------------------
// Token hashing
// ---------------------------------------------------------------------------

/**
 * Hash a plaintext session token with SHA-256.
 * The returned hex digest is what should be stored in the database.
 */
export function hashSessionToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

// ---------------------------------------------------------------------------
// Expiry helpers
// ---------------------------------------------------------------------------

/**
 * Return the expiry Date for a session created at `now`.
 * Defaults to the current wall-clock time when called without arguments.
 */
export function sessionExpiryFromNow(now: Date = new Date()): Date {
  return new Date(now.getTime() + DEFAULT_SESSION_TTL_MS);
}
