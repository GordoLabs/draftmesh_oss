// The one contract between the window (renderer) and the app (main process), and between the pages of a
// Deployer server and the server. The renderer never sees a secret again after it has sent it, never
// names a file path, and never sends a command: it picks from the methods of DeployerApi, and main
// validates every argument.

export const TARGET_IDS = ["digitalocean", "aws", "gcp", "server"] as const;
export type TargetId = (typeof TARGET_IDS)[number];

/**
 * What a deployment runs: "draftmesh", "deployer" (this Deployer as a server that admins open in a
 * browser), or a product that was added from its own repository.
 */
export type ProductId = string;

/** Something a product asks during setup. A password is never shown again after it was sent. */
export interface Question {
  id: string;
  /** The setting on the server that gets the answer. */
  env: string;
  label: string;
  hint?: string;
  type: "text" | "email" | "password";
  minLength?: number;
  optional?: boolean;
}
/** Where FieldErrors has the error of an answer. */
export const ANSWER_FIELD = "answer.";
export const answerField = (id: string): string => `${ANSWER_FIELD}${id}`;

/** What the pages know about a product. */
export interface ProductInfo {
  id: ProductId;
  /** In the middle of a sentence. */
  name: string;
  summary: string;
  /** What a server holds, such as "Your documents". */
  data: string;
  exampleDomain: string;
  memoryGb: number;
  /** It prints a one-time link to create the owner account. */
  ownerLink: boolean;
  /** It can limit which networks its pages open from (DeploymentSettings.allowedNetworks). */
  networks: boolean;
  /** An image somebody else publishes can be installed instead. */
  customImage: boolean;
  /** `oidc`: the path of the redirect address, or null without single sign-on. `workosAi`: AI tools can sign in through WorkOS. */
  signIn: { builtin: boolean; oidc: string | null; workos: boolean; workosAi: boolean };
  questions: Question[];
  /** The folder on the server that holds everything worth a backup. */
  dataFolder: string;
}

/** A file the user picked in a dialog main opened. Main keeps the path; the renderer gets a handle. */
export interface PickedFile {
  ref: string;
  name: string;
}

/** What the "connect" step sends. Held by main, in memory unless `remember` was asked for. */
export type Credentials =
  | { target: "digitalocean"; token: string }
  | { target: "aws"; kind: "keys"; accessKeyId: string; secretAccessKey: string; sessionToken?: string }
  | { target: "aws"; kind: "profile"; profile: string }
  | { target: "gcp"; keyFileRef: string }
  | {
      target: "server";
      host: string;
      port: number;
      user: string;
      /** Used once, to install the app's own SSH key; never stored. */
      auth: { kind: "password"; password: string } | { kind: "keyFile"; keyFileRef: string; passphrase?: string };
      /** The SHA256 host-key fingerprint the user confirmed; absent on the first try. */
      acceptedFingerprint?: string;
    };

/** The companies whose DNS the app can write to directly, wherever the server is. */
export const DNS_PROVIDER_IDS = ["cloudflare", "godaddy", "route53", "digitalocean", "hetzner", "porkbun"] as const;
export type DnsProviderId = (typeof DNS_PROVIDER_IDS)[number];
export const DNS_NAMES: Record<DnsProviderId, string> = {
  cloudflare: "Cloudflare", godaddy: "GoDaddy", route53: "Amazon Route 53", digitalocean: "DigitalOcean",
  hetzner: "Hetzner", porkbun: "Porkbun",
};

export type DnsCredentials =
  | { provider: "cloudflare" | "godaddy" | "digitalocean" | "hetzner"; token: string }
  | { provider: "route53"; accessKeyId: string; secretAccessKey: string }
  | { provider: "porkbun"; apiKey: string; secretKey: string };

/** Sign-in details the app holds for other deployments. Never the details themselves. */
export interface SavedKeys {
  /** The ones that also fit this deployment, each once. */
  offers: SavedKey[];
  /** The other deployments that use the very details this one uses now, by name. */
  sharedWith: string[];
}

export interface SavedKey {
  /** A deployment that uses them. */
  from: string;
  /** The account at a cloud. null for a DNS provider, which does not name one. */
  account: string | null;
  /** Every deployment that uses them, by name. */
  usedBy: string[];
}

/** A domain managed at a DNS provider. */
export interface DnsZone {
  /** What the provider's API calls it: an id, or the name again. */
  id: string;
  /** Such as "example.com". */
  name: string;
}

export interface DnsHost {
  provider: DnsProviderId;
  zone: DnsZone;
  /** Visitors go through Cloudflare's proxy. No other provider has one. */
  proxied: boolean;
}

export interface Choice {
  value: string;
  label: string;
  /** Short secondary text, such as "2 vCPU, 4 GB memory". */
  detail?: string;
  /** US dollars per month, only when the provider's API gave it. */
  monthlyUsd?: number;
  memoryMb?: number;
}

/** The pick lists for the settings step. An empty list means the target has no such setting. */
export interface TargetOptions {
  regions: Choice[];
  /** Google Cloud only: the zones of the asked-for region. */
  zones: Choice[];
  sizes: Choice[];
  /** DNS zones this account hosts. The app can create the record itself in one of these. */
  dnsZones: Choice[];
  /** What to preselect. */
  defaults: { region: string; zone: string; size: string };
  /** Problems worth showing that do not stop the user (such as "could not list DNS zones"). */
  notices: string[];
}

export type SignInSettings =
  | { kind: "builtin" }
  | { kind: "oidc"; issuer: string; clientId: string; name: string }
  | {
      kind: "workos";
      clientId: string;
      /** Its people join on their own and lose access with it. "" leaves joining to invites. */
      organizationId: string;
      /** The role they join with. */
      joinRole: "editor" | "commenter";
      /** Lets AI tools sign in through WorkOS too. "" leaves that off. */
      authkitDomain: string;
      name: string;
    };

export type ImageSettings =
  /** Built on the server from the source commit this deployment is pinned to. */
  | { kind: "release" }
  | { kind: "custom"; image: string };

export interface DeploymentSettings {
  domain: string;
  /** Names the cloud resources. Unused by `server`. */
  name: string;
  region: string;
  zone: string;
  size: string;
  diskGb: number;
  /** A dnsZones value, or "" when the user creates the record. */
  dnsZone: string;
  /** Where the app itself writes the address record, when `dnsZone` is "". */
  dnsHost: DnsHost | null;
  /**
   * Once the site opens through Cloudflare's proxy, its firewall lets nobody else in. Counts only on a
   * cloud, and with `dnsHost.proxied`.
   */
  onlyCloudflare: boolean;
  signIn: SignInSettings;
  image: ImageSettings;
  /** A Deployer only: the address ranges its pages open from. Empty lets any address try to sign in. */
  allowedNetworks: string[];
  /** What the user answered to the product's questions, by their id. Never a password. */
  answers: Record<string, string>;
}

/**
 * `clientSecret`: undefined keeps the stored one, "" clears it. For WorkOS it is the API key.
 * `secretAnswers`: the answers that are passwords; one that is left out stays as it is.
 */
export interface SettingsInput extends DeploymentSettings {
  clientSecret?: string;
  secretAnswers?: Record<string, string>;
}

/** Field name (a key of SettingsInput, answerField(), or "issuer" | "clientId" | "oidcName" | "organizationId" | "authkitDomain" | "image") to message. */
export type FieldErrors = Record<string, string>;

export interface UserError {
  /** One sentence: what went wrong. */
  title: string;
  /** What to do about it, in plain words. Never a command to run. */
  hint: string;
  /** Raw output for a "Show details" disclosure, already redacted. */
  detail?: string;
}

export type Result<T> = { ok: true; value: T } | { ok: false; error: UserError; fields?: FieldErrors };

export type ConnectOutcome =
  | { kind: "connected"; accountLabel: string }
  /** `server` only: ask the user to confirm the fingerprint, then connect again with it. */
  | {
      kind: "confirmHostKey";
      fingerprint: string;
      /** The fingerprint this address had before, when it is a different one: warn, don't greet. */
      previous?: string;
    };

export type Stage =
  /** Being configured; nothing exists yet. */
  | "draft"
  /** Terraform is working out the plan. */
  | "planning"
  /** `review` is set; waiting for the user's go-ahead. */
  | "review"
  | "applying"
  /** The machine exists; `finishing` is set (DNS, install, certificate). */
  | "finishing"
  | "ready"
  /** `error` is set. `hasResources` says whether anything may exist (and cost money). */
  | "failed"
  | "removing";

export type StepState = "pending" | "active" | "done" | "failed";

export interface ProgressStep {
  id: string;
  label: string;
  state: StepState;
  /** For example "12 s". */
  note?: string;
}

export interface PlanReview {
  create: { label: string; count: number }[];
  change: { label: string; count: number }[];
  remove: { label: string; count: number }[];
  /** The machine is replaced: a few minutes of downtime, documents kept. */
  replacesMachine: boolean;
  /** The server's price from the provider's API (the documents disk is extra); null when unknown. */
  monthlyUsd: number | null;
  /** Where to look up prices when monthlyUsd is null. */
  pricingUrl: string | null;
  /**
   * The address record the app will write at a DNS provider. `replaces`: where the name leads now, if
   * that is somewhere else. `proxyOnly`: the address is right, and only the proxy is turned on or off.
   */
  dns: { provider: DnsProviderId; domain: string; replaces: string | null; proxied: boolean; proxyOnly: boolean } | null;
  /** Addresses of the server that WorkOS does not have yet, or that the API key may not look up. Null when there is nothing to say. */
  workos: { add: WorkosAddress[]; byHand: WorkosAddress[] } | null;
}

/** `ai`: where AI tools connect, which WorkOS calls a resource indicator. */
export interface WorkosAddress {
  kind: "redirect" | "signOut" | "ai";
  uri: string;
}

export interface Finishing {
  publicIp: string;
  dns: {
    /** True when the app sees to the record itself. */
    automatic: boolean;
    /** Where the app writes it, as deployed: the settings may hold a later choice. */
    host: DnsHost | null;
    /** Why the app could not. The user can add the record by hand, or updateDns() tries again. */
    problem: UserError | null;
    /** `proxied`: the name leads to Cloudflare's proxy, and the site has not answered through it yet. */
    state: "waiting" | "proxied" | "resolved" | "wrong";
    /** The addresses the name resolves to now, when `wrong`. */
    found: string[];
  };
  install: { state: StepState; lines: string[] };
  site: { state: StepState };
  /** A one-time setup link has been read. The link itself never reaches the renderer. */
  setupLinkReady: boolean;
}

/** How far the limit to Cloudflare's addresses is (DeploymentSettings.onlyCloudflare). */
export type WebLimitState =
  /** Everyone can connect, as the user wants. */
  | "off"
  /** The server's configuration is from before the limit existed: it needs an update first. */
  | "unavailable"
  /** Wanted. The app waits until it is sure that the site opens through Cloudflare. */
  | "waiting"
  /** Wanted, but the app needs the sign-in details of the cloud account again. */
  | "connect"
  /** The firewall is being changed right now. */
  | "changing"
  /** The last try failed, and everyone can connect; `problem` says why. */
  | "stuck"
  | "on"
  /** On, but the app has not seen the site open since. It may be closed to everyone. */
  | "unsure"
  /** On, and Cloudflare has added addresses since. */
  | "outdated"
  /** On, but the name does not lead to Cloudflare: the site is closed to everyone. */
  | "bypassed"
  /** Not wanted any more, but the firewall may still have it. */
  | "opening";

export interface DeploymentView {
  id: string;
  product: ProductId;
  /** The product, as the next deployment installs it. */
  about: ProductInfo;
  target: TargetId;
  stage: Stage;
  createdAt: string;
  settings: DeploymentSettings;
  hasClientSecret: boolean;
  /** The ids of the questions with a saved password. */
  answered: string[];
  /** "missing": the user must reconnect before a cloud action. */
  credentials: "missing" | "session" | "remembered";
  accountLabel: string | null;
  /** The DNS providers the app has sign-in details for. */
  dnsConnected: DnsProviderId[];
  /** The app made the live address record at a DNS provider, and deletes it with the deployment. */
  ownsDnsRecord: boolean;
  /**
   * Address records the app made and could not delete yet: of a deleted deployment (without
   * `hasResources`), or of names a running site had before. updateDns() tries again.
   */
  dnsLeft: { provider: DnsProviderId; domain: string }[];
  /** Something may exist in the cloud account or on the server. */
  hasResources: boolean;
  url: string;
  progress: ProgressStep[];
  review: PlanReview | null;
  finishing: Finishing | null;
  error: UserError | null;
  /** The last remote access, setup link or similar request failed; the deployment itself is as it was. */
  problem: UserError | null;
  /** stage "failed" because a delete stopped part-way: "try again" means destroy(), never plan(). */
  removalFailed: boolean;
  /**
   * forget(id, true) would be accepted: a delete of the user's own server failed, or the last delete
   * of a cloud deployment found nothing of it in the account. The stage can be any that is at rest.
   */
  canAbandon: boolean;
  /** discardPlan() would be accepted: it drops a plan, a failed plan, or edits not deployed yet. */
  canDiscard: boolean;
  /** The documents disk can no longer be changed. */
  diskFixed: boolean;
  /** Clouds only: SSH is reachable from the user's address. */
  sshOpen: boolean;
  /** Null when the site does not go through Cloudflare's proxy, or its firewall is not the app's. */
  webLimit: WebLimitState | null;
  /** The next deployment can limit the site to Cloudflare. False until an update for a server from an older version of the app. */
  canLimitWeb: boolean;
  /** The commit the server runs or will run, for `image.kind === "release"`. */
  releaseCommit: string;
  /** The repository that commit is from, such as "https://github.com/GordoLabs/draftmesh_oss". */
  repository: string;
  /** The source (SourceView) has another commit than the deployment runs. */
  upgradeAvailable: boolean;
}

/** Where new servers and updates get a product from: the newest commit of one branch. */
/** A product the Deployer knows about, whether or not it was added yet. */
export interface ListedProduct {
  id: ProductId;
  name: string;
  summary: string;
  repository: string;
  branch: string;
}

export interface SourceView {
  product: ProductId;
  /** Without ".git" at the end. */
  repository: string;
  branch: string;
  /** The public DraftMesh repository and its main branch. Always false for an added product. */
  isDefault: boolean;
  /** For a private repository. "missing": it was not kept, and has to be entered again. */
  token: "none" | "saved" | "missing";
  /** The newest commit seen on the branch; null when there is none yet. */
  commit: string | null;
  /** When the branch was last read. null: never, so `commit` is the one that came with the Deployer. */
  checkedAt: string | null;
  /** Why the last look failed. `commit` is then from an earlier one. */
  problem: UserError | null;
}

export interface SourceInput {
  /** "owner/name" on github.com, or the address of a repository on github.com or a GitHub Enterprise server. */
  repository: string;
  branch: string;
  /** undefined keeps the saved one while the repository stays the same, "" removes it. */
  token?: string;
}

export interface AppInfo {
  /** "server": the pages are open in a browser, and everything happens on the Deployer's server. */
  edition: "app" | "server";
  version: string;
  platform: "darwin" | "win32" | "linux";
  /** The OS can encrypt remembered credentials. When false, `remember` is refused. */
  canRemember: boolean;
}

/** The links the renderer may ask main to open. Main owns the URLs. */
export const LINK_IDS = [
  "do-signup", "do-token", "aws-signup", "aws-keys", "aws-pricing", "gcp-signup", "gcp-service-accounts",
  "gcp-compute-api", "gcp-pricing", "deployment-guide",
  "workos-keys", "workos-organizations", "workos-guide", "entra-apps", "google-clients", "cloudflare-tokens", "godaddy-tokens", "hetzner-console", "porkbun-keys",
] as const;
export type LinkId = (typeof LINK_IDS)[number];

export interface DeployerApi {
  appInfo(): Promise<AppInfo>;
  list(): Promise<DeploymentView[]>;
  /** Called with the full view after every change. Returns the unsubscribe function. */
  onChange(listener: (view: DeploymentView) => void): () => void;
  /** Called with the id after a deployment is removed from the list. */
  onRemoved(listener: (id: string) => void): () => void;

  /** What can be deployed: DraftMesh, the Deployer as a server, then the added products. */
  products(): Promise<ProductInfo[]>;
  /** The products this Deployer comes with a list of. One is added, like any other, before its first deployment. */
  listedProducts(): Promise<ListedProduct[]>;
  /** Reads deployer.json at the newest commit of a repository, and adds the product it describes. */
  addProduct(input: SourceInput): Promise<Result<ProductInfo>>;
  /** Refused while a deployment runs it. */
  removeProduct(product: ProductId): Promise<Result<null>>;

  /** Where new servers and updates come from. One setting for all deployments of a product; DraftMesh when left out. */
  source(product?: ProductId): Promise<SourceView>;
  /** Changes it, once the branch could be read there. Running servers follow with their next update. */
  saveSource(input: SourceInput, product?: ProductId): Promise<Result<SourceView>>;
  /** Looks for a newer commit now. */
  checkSource(product?: ProductId): Promise<SourceView>;

  create(target: TargetId, product?: ProductId): Promise<Result<DeploymentView>>;
  pickFile(purpose: "gcp-key" | "ssh-key"): Promise<PickedFile | null>;
  awsProfiles(): Promise<string[]>;
  /** What the user can pick instead of entering it again: for the cloud account, or for a DNS provider. */
  savedKeys(id: string, provider?: DnsProviderId): Promise<SavedKeys>;
  /** `everywhere`: also for the deployments in `sharedWith`, as far as the new details reach what they have. */
  connect(id: string, credentials: Credentials, remember: boolean, everywhere?: boolean): Promise<Result<ConnectOutcome>>;
  /** Connects with the details of the deployment `from`, checked again first. */
  connectSaved(id: string, from: string, everywhere?: boolean): Promise<Result<ConnectOutcome>>;
  options(id: string, region?: string): Promise<Result<TargetOptions>>;
  saveSettings(id: string, input: SettingsInput): Promise<Result<DeploymentView>>;

  /** Who runs the name servers of a domain: a provider the app knows, "other", or null when unknown. */
  detectDns(domain: string): Promise<DnsProviderId | "other" | null>;
  /** Checks and keeps the sign-in details for a DNS provider, and lists its domains. */
  connectDns(id: string, credentials: DnsCredentials, remember: boolean, everywhere?: boolean): Promise<Result<DnsZone[]>>;
  connectDnsSaved(id: string, provider: DnsProviderId, from: string, everywhere?: boolean): Promise<Result<DnsZone[]>>;
  /** The domains at a provider in `dnsConnected`. */
  dnsZones(id: string, provider: DnsProviderId): Promise<Result<DnsZone[]>>;

  /** Starts planning; follow the view. Also how a failed or ready deployment is changed. */
  plan(id: string): Promise<Result<null>>;
  /** Carries out the reviewed plan. Refused unless the stage is "review". */
  apply(id: string): Promise<Result<null>>;
  /** Leaves "review" (or a failed plan) without applying, and drops edits that were not deployed. */
  discardPlan(id: string): Promise<Result<null>>;
  /** Runs the finishing checks again (after a failure there, or an app restart). */
  resume(id: string): Promise<Result<null>>;
  /** Tries again to write the address record while finishing, or to delete the ones in `dnsLeft`. */
  updateDns(id: string): Promise<Result<null>>;

  openSite(id: string): Promise<Result<null>>;
  /** Opens the one-time setup link in the browser. */
  openSetupLink(id: string): Promise<Result<null>>;
  /** Restarts the product on the server so that it prints a new link, and reads it. */
  renewSetupLink(id: string): Promise<Result<null>>;
  /** Clouds only: opens SSH to this computer's current address, or closes it. */
  setSsh(id: string, open: boolean): Promise<Result<null>>;
  /**
   * Clouds only. On: lets only Cloudflare connect to the site, once it opens that way; again, it brings
   * the list of addresses up to date. Off: lets everyone connect.
   */
  setWebLimit(id: string, on: boolean): Promise<Result<null>>;
  /** Pins the deployment to the newest commit of the source, then plans. */
  upgrade(id: string): Promise<Result<null>>;
  /** Deletes everything, documents included. `confirmDomain` must equal the domain. */
  destroy(id: string, confirmDomain: string): Promise<Result<null>>;
  /**
   * Removes a deployment from the list. One with resources is refused, except with `abandon` while the
   * view says canAbandon: the machine is gone or unreachable, and nothing of it is touched.
   */
  forget(id: string, abandon?: boolean): Promise<Result<null>>;

  copyText(text: string): Promise<void>;
  openLink(link: LinkId): Promise<void>;
  /** Shows the deployment's folder (Terraform state, settings) in the file manager. */
  revealFolder(id: string): Promise<void>;
}
