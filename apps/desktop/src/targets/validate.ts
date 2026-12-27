// The settings checks. They mirror deploy/terraform/modules/bootstrap/variables.tf and the server's
// own reading of the oidc and workos settings (apps/daemon/src/oss/auth-config.ts): a value either one refuses
// would otherwise fail only after the machine has been paid for.
import type { DeploymentSettings, FieldErrors, SettingsInput } from "../shared/contract";
import type { DeploymentRecord } from "../shared/internal";
import { isNetwork } from "../shared/networks";
import { inZone } from "./common";

const DOMAIN = /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;
const IMAGE = /^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/;
const NAME = /^[a-z]([-a-z0-9]*[a-z0-9])?$/;
const SLUG = /^[a-z0-9][a-z0-9.-]*$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

function domainError(domain: string): string | null {
  if (!domain) return "Enter the web address people will open, such as docs.example.com.";
  if (/[:/]/.test(domain)) return "Enter only the name, such as docs.example.com, without https:// or anything after a slash.";
  if (/[A-Z]/.test(domain)) return "Use lower-case letters only.";
  if (domain.length > 253 || domain.split(".").some((label) => label.length > 63) || !DOMAIN.test(domain)) {
    return "This is not a complete web address. It should look like docs.example.com.";
  }
  return null;
}

/** Limits of the server's env file, which wraps each value in single quotes. */
function envError(value: string): string | null {
  if (/['\r\n]/.test(value)) return "This may not contain a single quote (') or a line break.";
  if (value.endsWith("\\")) return "This may not end with a backslash (\\).";
  return null;
}

function issuerError(issuer: string): string | null {
  const message = "Enter your sign-in provider's address, starting with https://.";
  let url: URL;
  try {
    url = new URL(issuer);
  } catch {
    return message;
  }
  if (url.protocol !== "https:" || /\s/.test(issuer)) return message;
  if (url.username || url.password || /[?#]/.test(issuer)) return "Enter the address without a user name, a ? or a #.";
  // The server refuses any other Microsoft address: only a tenant's own ID matches the tokens.
  if (url.hostname === "login.microsoftonline.com" && !/^\/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\/v2\.0$/i.test(url.pathname)) {
    return "Enter the directory (tenant) ID from Microsoft Entra ID. It looks like 00000000-0000-0000-0000-000000000000.";
  }
  if (!url.hostname.includes(".")) return "Enter the whole address, such as id.example.com.";
  return envError(issuer);
}

function clientIdError(clientId: string): string | null {
  if (!clientId) return "Enter the client ID your sign-in provider gave you.";
  if (Array.from(clientId).length > 255 || /\s/.test(clientId) || CONTROL.test(clientId)) {
    return "A client ID has no spaces and is at most 255 characters.";
  }
  return envError(clientId);
}

function organizationError(id: string): string | null {
  return id === "" || /^org_[A-Za-z0-9]{1,128}$/.test(id) ? null : "A WorkOS organization ID starts with org_. Leave this empty to invite people yourself.";
}

function authkitError(domain: string): string | null {
  return domain === "" || DOMAIN.test(domain) ? null : "Enter only the name, such as example.authkit.app, without https://.";
}

function oidcNameError(name: string): string | null {
  if (Array.from(name.trim()).length > 60 || CONTROL.test(name)) return "Use at most 60 characters, on one line.";
  return envError(name);
}

function secretError(secret: string): string | null {
  if (secret && !secret.trim()) return "Enter the client secret, or leave this empty.";
  return envError(secret);
}

/** Drops the fields with nothing wrong. */
function collect(checks: Record<string, string | null>): FieldErrors {
  return Object.fromEntries(Object.entries(checks).filter((e): e is [string, string] => e[1] !== null));
}

/** The checks for every target. */
export function validateShared(s: SettingsInput): FieldErrors {
  const { signIn, image } = s;
  const oidc = signIn.kind === "oidc";
  const workos = signIn.kind === "workos";
  return collect({
    domain: domainError(s.domain),
    // Two owners of one record would undo each other.
    dnsHost: s.dnsHost && s.dnsZone
      ? "Choose one place where the app creates the address record."
      : s.dnsHost && s.domain !== "" && !inZone(s.domain, s.dnsHost.zone.name)
        ? `${s.dnsHost.zone.name} cannot hold ${s.domain}. Choose the domain your address ends with.`
        : s.dnsHost?.proxied && s.dnsHost.provider !== "cloudflare"
          ? "Only Cloudflare can put its proxy in front of the site."
          : null,
    image:
      image.kind === "custom" && !IMAGE.test(image.image)
        ? "Enter a container image name, such as registry.example.com/draftmesh:1.2.3."
        : null,
    issuer: oidc ? issuerError(signIn.issuer) : null,
    clientId: oidc || workos ? clientIdError(signIn.clientId) : null,
    oidcName: oidc || workos ? oidcNameError(signIn.name) : null,
    organizationId: workos ? organizationError(signIn.organizationId) : null,
    authkitDomain: workos ? authkitError(signIn.authkitDomain) : null,
    clientSecret:
      s.clientSecret === undefined ? null
        : oidc ? secretError(s.clientSecret)
          : workos && /\s/.test(s.clientSecret) ? "An API key has no spaces." : workos ? envError(s.clientSecret) : null,
  });
}

/** The checks for the targets that create a machine. */
export function validateCloud(s: SettingsInput): FieldErrors {
  return collect({
    name:
      s.name.length <= 40 && NAME.test(s.name)
        ? null
        : "Use 1 to 40 lower-case letters, digits and dashes. Start with a letter, and do not end with a dash.",
    region: SLUG.test(s.region) ? null : "Choose a region.",
    size: SLUG.test(s.size) ? null : "Choose a size.",
    diskGb:
      Number.isInteger(s.diskGb) && s.diskGb >= 10 && s.diskGb <= 1000 ? null : "Enter a whole number of GB from 10 to 1000.",
  });
}

/** For a provider whose zone value is the domain name itself. */
export function zoneNameError(domain: string, zone: string): FieldErrors {
  return zone === "" || inZone(domain, zone)
    ? {}
    : { dnsZone: `${zone} cannot hold ${domain || "this address"}. Choose the domain your address ends with.` };
}

/** For a Deployer: who may open its pages. */
export function networksError(networks: string[]): string | null {
  const wrong = networks.find((network) => !isNetwork(network));
  return wrong === undefined ? null : `"${wrong}" is not an address range. Enter one like 203.0.113.0/24, or a single address.`;
}

/** The server's settings beyond the ones Terraform sets itself. Holds the client secret or API key. */
export function extraEnv(
  { product, settings, repository, branch }: Pick<DeploymentRecord, "product" | "settings" | "repository" | "branch">, clientSecret: string | undefined,
): Record<string, string> {
  return { ...(product === "deployer" ? deployerEnv(settings, repository, branch) : {}), ...signInEnv(settings, clientSecret) };
}

/** A new Deployer gets DraftMesh from the same place as the one that set it up, until its admins choose another. */
function deployerEnv({ allowedNetworks }: DeploymentSettings, repository: string, branch: string): Record<string, string> {
  return {
    ...(allowedNetworks.length > 0 ? { DRAFTMESH_DEPLOYER_ALLOWED_NETWORKS: allowedNetworks.join(",") } : {}),
    DRAFTMESH_DEPLOYER_REPOSITORY: repository,
    DRAFTMESH_DEPLOYER_BRANCH: branch,
  };
}

function signInEnv(settings: DeploymentSettings, clientSecret: string | undefined): Record<string, string> {
  const { signIn } = settings;
  if (signIn.kind === "builtin") return {};
  const name = signIn.name.trim();
  if (signIn.kind === "workos") {
    const { clientId, organizationId, joinRole, authkitDomain } = signIn;
    return {
      DRAFTMESH_AUTH_PROVIDER: "workos",
      DRAFTMESH_WORKOS_CLIENT_ID: clientId,
      ...(clientSecret ? { DRAFTMESH_WORKOS_API_KEY: clientSecret } : {}),
      ...(organizationId ? { DRAFTMESH_WORKOS_ORGANIZATION_ID: organizationId, DRAFTMESH_WORKOS_JOIN_ROLE: joinRole } : {}),
      ...(authkitDomain ? { DRAFTMESH_WORKOS_AUTHKIT_DOMAIN: authkitDomain } : {}),
      ...(name ? { DRAFTMESH_WORKOS_NAME: name } : {}),
    };
  }
  return {
    DRAFTMESH_AUTH_PROVIDER: "oidc",
    DRAFTMESH_OIDC_ISSUER: signIn.issuer,
    DRAFTMESH_OIDC_CLIENT_ID: signIn.clientId,
    ...(clientSecret ? { DRAFTMESH_OIDC_CLIENT_SECRET: clientSecret } : {}),
    ...(name ? { DRAFTMESH_OIDC_NAME: name } : {}),
  };
}
