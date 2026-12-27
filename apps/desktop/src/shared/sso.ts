// The identity providers the app knows by name. The server only gets an issuer address: these are ways to
// ask for it in the words of the provider's own console.

export const SSO_PROVIDERS = ["entra", "okta", "google", "keycloak", "other"] as const;
export type SsoProvider = (typeof SSO_PROVIDERS)[number];

const ENTRA = "https://login.microsoftonline.com/";
const GOOGLE = "https://accounts.google.com";

/** The issuer for what somebody typed. "" while there is nothing to make one from. */
export function issuerOf(provider: SsoProvider, typed: string): string {
  const text = typed.trim();
  switch (provider) {
    case "google": return GOOGLE;
    case "entra": return `${ENTRA}${text}/v2.0`;
    case "okta": {
      // People copy the address of the admin console, which signs nobody in.
      const host = text.toLowerCase().replace(/^https?:\/\//, "").replace(/[/?#].*$/, "").replace(/-admin(?=\.okta(preview|-emea)?\.com$)/, "");
      return host && `https://${host}`;
    }
    default: return text;
  }
}

/** Reads a saved issuer back into the provider and what to show in its field. null: nothing was chosen yet. */
export function readIssuer(issuer: string): { provider: SsoProvider; typed: string } | null {
  if (issuer === "") return null;
  if (issuer === GOOGLE) return { provider: "google", typed: "" };
  if (issuer.startsWith(ENTRA)) return { provider: "entra", typed: issuer.slice(ENTRA.length).replace(/\/v2\.0$/, "") };
  if (/^https:\/\/[^/]+\.okta(preview|-emea)?\.com$/.test(issuer)) return { provider: "okta", typed: issuer.slice("https://".length) };
  if (/\/realms\/[^/]+$/.test(issuer)) return { provider: "keycloak", typed: issuer };
  return { provider: "other", typed: issuer };
}
