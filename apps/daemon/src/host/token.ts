import * as crypto from "node:crypto";

export function mintToken(): string {
  return crypto.randomBytes(32).toString("base64url");
}

export function tokensMatch(provided: string, expected: string): boolean {
  const providedBytes = Buffer.from(provided);
  const expectedBytes = Buffer.from(expected);
  if (providedBytes.length !== expectedBytes.length) return false;
  return crypto.timingSafeEqual(providedBytes, expectedBytes);
}

/**
 * The internal bearer token for one deployment (#1728).
 *
 * Discovery hands the browser this token, and the WebSocket upgrade gate
 * checks it. With more than one app replica behind the load balancer, the
 * discovery request and the upgrade can land on different replicas, so a
 * token minted per process refused about half of all upgrades with 401 and
 * kept the "Live updates unavailable" banner up. Every replica of one deploy
 * therefore derives the same token: an HMAC of a secret they already share,
 * domain-separated and salted with the deploy's identity (its image), so the
 * token still changes on every deploy, as the per-boot token did. Without a
 * deploy identity (a single local process) it stays a fresh random token.
 */
export function resolveInternalToken(opts: { secret: string; deployId: string | undefined }): string {
  const deployId = opts.deployId?.trim() ?? "";
  if (deployId === "" || opts.secret === "") return mintToken();
  return crypto
    .createHmac("sha256", opts.secret)
    .update(`draftmesh/internal-token/v1\0${deployId}`)
    .digest("base64url");
}
