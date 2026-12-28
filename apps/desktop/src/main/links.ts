import type { LinkId } from "../shared/contract";

/** The only outside pages the renderer can ask for. */
export const LINKS: Record<LinkId, string> = {
  "do-signup": "https://cloud.digitalocean.com/registrations/new",
  "do-token": "https://cloud.digitalocean.com/account/api/tokens",
  "aws-signup": "https://portal.aws.amazon.com/billing/signup",
  "aws-keys": "https://console.aws.amazon.com/iam/home#/users",
  "aws-pricing": "https://aws.amazon.com/ec2/pricing/on-demand/",
  "gcp-signup": "https://console.cloud.google.com/freetrial",
  "gcp-service-accounts": "https://console.cloud.google.com/iam-admin/serviceaccounts",
  "gcp-compute-api": "https://console.cloud.google.com/apis/library/compute.googleapis.com",
  "gcp-pricing": "https://cloud.google.com/products/compute/pricing",
  "deployment-guide": "https://github.com/GordoLabs/draftmesh_oss/blob/main/docs/deployment.md",
  "workos-keys": "https://dashboard.workos.com/api-keys",
  "workos-organizations": "https://dashboard.workos.com/organizations",
  "workos-guide": "https://github.com/GordoLabs/draftmesh_oss/blob/main/docs/workos.md",
  "entra-apps": "https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade",
  "google-clients": "https://console.cloud.google.com/auth/clients",
  "cloudflare-tokens": "https://dash.cloudflare.com/profile/api-tokens",
  "godaddy-tokens": "https://developer.godaddy.com/personal-access-token",
  "hetzner-console": "https://console.hetzner.com/projects",
  "porkbun-keys": "https://porkbun.com/account/api",
};
