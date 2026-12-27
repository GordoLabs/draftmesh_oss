// What Microsoft Entra ID does differently from other OpenID Connect providers.
//
//  - Its tokens carry no `email_verified`. The nearest is `xms_edov` ("email domain owner verified"), an
//    optional claim that an application's registration has to ask for. Without it the address is only what
//    somebody typed, in the guest's own tenant too, so it must never pick out an existing member.
//  - Its shared endpoints (`common`, `organizations`) and a tenant's domain name all answer discovery with
//    another issuer than the one configured, so only the tenant ID works.

const HOSTS: ReadonlySet<string> = new Set([
  "login.microsoftonline.com",
  "login.microsoftonline.us",
  "login.partner.microsoftonline.cn",
]);
const TENANT_PATH = /^\/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\/v2\.0$/i;

export function isEntraIssuer(issuer: string): boolean {
  try {
    return HOSTS.has(new URL(issuer).hostname);
  } catch {
    return false;
  }
}

/** Whether an Entra issuer names one tenant by its ID, on the v2.0 endpoint. */
export function isEntraTenantIssuer(issuer: string): boolean {
  return isEntraIssuer(issuer) && TENANT_PATH.test(new URL(issuer).pathname);
}

/** Microsoft documents a Boolean; tokens have also carried it as 1 and as text. null: the claim is absent. */
export function entraEmailVerified(claims: Record<string, unknown>): boolean | null {
  const value = claims.xms_edov;
  if (value === undefined || value === null) return null;
  return value === true || value === 1 || value === "1" || value === "true";
}
