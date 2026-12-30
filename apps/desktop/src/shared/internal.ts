// The seams between the main-process modules, so each can be built and tested against fakes.
import type {
  Choice, ConnectOutcome, Credentials, DeploymentSettings, DnsCredentials, DnsProviderId, DnsZone, FieldErrors, ProductId, SettingsInput, SourceInput, SourceView, TargetId, TargetOptions, UserError, WorkosAddress,
} from "./contract";

import type { Product } from "../products";

/** Thrown by any module for a failure the user can act on; the manager turns it into a UserError. */
export class DeployError extends Error {
  readonly user: UserError;
  constructor(user: UserError, options?: { cause?: unknown }) {
    super(user.title, options);
    this.name = "DeployError";
    this.user = user;
  }
}

/** A delete found nothing of the deployment in the account it was made in, although the state names resources. */
export class NothingFoundError extends DeployError {
  constructor(user: UserError) {
    super(user);
    this.name = "NothingFoundError";
  }
}

// --- DNS providers ---------------------------------------------------------

/** One value of an address record. */
export interface AddressRecord {
  /** What the provider's API calls it. */
  id: string;
  type: "A" | "AAAA" | "CNAME";
  value: string;
  /** Visitors get Cloudflare's addresses instead of `value`. */
  proxied?: true;
  /** It answers by rules the app cannot keep. */
  routed?: true;
}

export interface DnsCall {
  credentials: DnsCredentials;
  signal?: AbortSignal;
}

/** The app only ever touches single A records at one name. Every method throws DeployError. */
export interface DnsProvider {
  /** The domains these details can change. Also how new details are checked. */
  zones(call: DnsCall): Promise<DnsZone[]>;
  /** The A, AAAA and CNAME records at exactly `domain`. */
  find(call: DnsCall, zone: DnsZone, domain: string): Promise<AddressRecord[]>;
  /** Adds an A record where find() returned none. `proxied` matters at Cloudflare only. */
  create(call: DnsCall, zone: DnsZone, domain: string, ip: string, proxied: boolean): Promise<void>;
  /** Points the only A record at `ip`. */
  update(call: DnsCall, zone: DnsZone, domain: string, record: AddressRecord, ip: string, proxied: boolean): Promise<void>;
  /** Deletes the only A record. */
  remove(call: DnsCall, zone: DnsZone, domain: string, record: AddressRecord): Promise<void>;
}

/** An A record the app made. Kept from just before it is written until it is known to be gone. */
export interface ManagedDns {
  provider: DnsProviderId;
  zone: DnsZone;
  domain: string;
  ip: string;
  proxied: boolean;
  /** The provider confirmed it. Without that, a record at the address may also be one the user added. */
  written: boolean;
}

// --- WorkOS ----------------------------------------------------------------

/** Adds to the user's WorkOS environment what a server needs there. Every method throws DeployError. */
export interface WorkosSetup {
  /** Changes nothing. `add`: not there yet. `byHand`: the key may not look, so the user has to. */
  check(apiKey: string, addresses: WorkosAddress[]): Promise<{ add: WorkosAddress[]; byHand: WorkosAddress[] }>;
  /** Safe to repeat. */
  add(apiKey: string, addresses: WorkosAddress[]): Promise<void>;
}

// --- What is on disk -------------------------------------------------------

/** One deployment, as persisted (no secrets). */
export interface DeploymentRecord {
  version: 1;
  id: string;
  product: ProductId;
  /** What its settings file said at `releaseCommit`; null for DraftMesh and the Deployer, which this app knows. Read it with productOf(). */
  definition: Product | null;
  target: TargetId;
  createdAt: string;
  settings: DeploymentSettings;
  accountLabel: string | null;
  /** The provider's stable id for the account (TargetAdapter.verify). The one thing accounts are compared by. */
  accountId: string | null;
  /** 40 hex characters: what `image.kind === "release"` builds. Changes only on upgrade. */
  releaseCommit: string;
  /** Where that commit is, without ".git". Changes with it. */
  repository: string;
  /** The branch it was the newest commit of. */
  branch: string;
  /** The server needs an access token (DeploymentSecrets.gitToken) to read the repository. */
  privateRepository: boolean;
  /** Written before the first apply starts; cleared only after a destroy that succeeded. */
  hasResources: boolean;
  /** The last apply finished. */
  applied: boolean;
  /** Some apply finished since the resources were created: the data disk exists, so its size is fixed. */
  everApplied: boolean;
  /** The address and zone of the last apply that finished; null before the first. */
  deployedDns: { domain: string; dnsZone: string } | null;
  /** The addresses and zones of applies since then that did not finish: a DNS record found there may be their own. */
  attemptedDns: { domain: string; dnsZone: string }[] | null;
  /** Address records at DNS providers (settings.dnsHost) that are this deployment's own. */
  dnsRecords: ManagedDns[];
  /** Where the name leads now, when the user has agreed that the app points it here instead. */
  dnsReplaces: string | null;
  /** The user has agreed that the app turns Cloudflare's proxy on or off for a record that is right otherwise. */
  dnsProxyAgreed: boolean;
  /** A delete started and has not finished: only another delete (or forget) may follow. */
  removing: boolean;
  /** The first-boot install failed, so the next follow() has to run it again. */
  installFailed: boolean;
  /** The site answered and the finishing steps completed. */
  ready: boolean;
  /** The user's address SSH is open to ("203.0.113.7/32"), or "" when closed. */
  sshCidr: string;
  /** The Cloudflare ranges the site is limited to, sorted; empty while everyone may connect. */
  webLimit: string[];
  /** The user's address the limit lets in as well while a deployment is checked and SSH is closed, or "". */
  webSelf: string;
  /** The firewall may be limited, and the app has not seen the site open through Cloudflare since. Saved before the change. */
  webCheck: boolean;
  /** `server`: how to reach it. */
  server: { host: string; port: number; user: string } | null;
  /** Pinned SSH host key fingerprint ("SHA256:..."); null means trust the next one and pin it. */
  hostKey: string | null;
  /** Outputs of the last apply. */
  outputs: { publicIp: string; url: string } | null;
}

export interface DeploymentSecrets {
  credentials?: StoredCredentials;
  oidcClientSecret?: string;
  /** The passwords among the answers to the product's questions, by the question's id. */
  answers?: Record<string, string>;
  /** The one the server was set up with. Another one would change its configuration. */
  gitToken?: string;
  /** Kept for each provider, so that a record can still be deleted after the domain has moved to another. */
  dns?: Partial<Record<DnsProviderId, DnsCredentials>>;
}

/** Credentials once accepted. A file's contents are read when the user connects. */
export type StoredCredentials =
  | { target: "digitalocean"; token: string }
  | { target: "aws"; kind: "keys"; accessKeyId: string; secretAccessKey: string; sessionToken?: string }
  | { target: "aws"; kind: "profile"; profile: string }
  | { target: "gcp"; serviceAccountJson: string }
  | { target: "server" };

export interface KeyPair {
  /** OpenSSH format, unencrypted. */
  privateKey: string;
  /** One `ssh-ed25519 AAAA... draftmesh-deployer` line. */
  publicKey: string;
  /** Path of the private key file (mode 0600). */
  privateKeyPath: string;
}

export interface DeploymentStore {
  list(): Promise<DeploymentRecord[]>;
  get(id: string): Promise<DeploymentRecord | null>;
  /** Atomic replace. Creates the folder (mode 0700) with its frozen template copy on first save. */
  save(record: DeploymentRecord): Promise<void>;
  /** Deletes the folder. The caller has checked hasResources. */
  remove(id: string): Promise<void>;
  /** Replaces the frozen template copy with this app's (on upgrade). Never touches state. */
  refreshTemplates(id: string): Promise<void>;
  /**
   * Makes the copy fit the record: the one from before a refresh comes back, unless the record has moved
   * to another release since. A copy the server does not run would make every change of the firewall more than that.
   */
  settleTemplates(id: string): Promise<void>;
  folder(id: string): string;
  /** The frozen template copy can limit who reaches the site. Terraform only warns about a variable it does not know. */
  canLimitWeb(id: string): Promise<boolean>;
  /** Session secrets win over remembered ones. */
  secrets(id: string): Promise<DeploymentSecrets>;
  secretsKind(id: string): Promise<"missing" | "session" | "remembered">;
  setCredentials(id: string, credentials: StoredCredentials, remember: boolean): Promise<void>;
  setClientSecret(id: string, secret: string): Promise<void>;
  /** Adds to the saved ones. "" clears one. */
  setAnswers(id: string, answers: Record<string, string>): Promise<void>;
  /** "" clears it. */
  setGitToken(id: string, token: string): Promise<void>;
  setDnsCredentials(id: string, credentials: DnsCredentials, remember: boolean): Promise<void>;
  /** The details secrets() has for this provider are remembered ones. */
  remembersDns(id: string, provider: DnsProviderId): Promise<boolean>;
  /** Created on first use. */
  keyPair(id: string): Promise<KeyPair>;
}

/** Electron's safeStorage, or a fake. */
export interface SecretBox {
  available(): boolean;
  encrypt(plain: string): Buffer;
  decrypt(sealed: Buffer): string;
}

// --- Where products come from ------------------------------------------------

/** What a server builds: one commit of one repository. */
export interface Release {
  repository: string;
  branch: string;
  commit: string;
  /** For a private repository. */
  token?: string;
  /** For an added product: its settings file at this commit. */
  definition?: Product;
}

export interface Source {
  view(): Omit<SourceView, "product">;
  /** The newest known commit, without asking anyone. */
  latest(): { repository: string; branch: string; commit: string | null; definition?: Product };
  /** The same, ready to install. Throws DeployError when there is no commit, or its token has to be entered again. */
  release(): Release;
  /** Throws DeployError, and changes nothing, when the branch can't be read. */
  save(input: SourceInput): Promise<void>;
  /** A failure is kept for view(). Never rejects. */
  check(): Promise<void>;
  /** The Deployer can be installed from this commit. null when that could not be found out. */
  hasDeployer(release: Release): Promise<boolean | null>;
}

/** The products that were added, each with a source of its own. */
export interface Shelf {
  /** By name. */
  products(): Product[];
  source(product: ProductId): Source | null;
  /** Throws DeployError when the repository has no usable settings file, or its product is there already. */
  add(input: SourceInput): Promise<Product>;
  remove(product: ProductId): void;
}

// --- Terraform -------------------------------------------------------------

export interface TerraformRun {
  /** The configuration folder's name under deploy/terraform. */
  root: TargetId;
  /** The deployment folder (DeploymentStore.folder). */
  folder: string;
  /** Written to a .tfvars.json file; never a secret. */
  vars: Record<string, unknown>;
  /** Provider credentials and TF_VAR_* secrets, for the child process only. */
  env: Record<string, string>;
  /** Strings to redact from anything reported. */
  redact: string[];
  signal?: AbortSignal;
}

export interface PlannedChange {
  /** Such as "aws_instance.this". */
  address: string;
  type: string;
  action: "create" | "update" | "delete" | "replace";
}

export interface TerraformEvent {
  kind: "init" | "start" | "progress" | "done" | "error";
  address?: string;
  action?: "create" | "update" | "delete" | "read";
  elapsedSeconds?: number;
  message: string;
}

export interface Terraform {
  /** Downloads and verifies the pinned Terraform when it is not there yet. */
  ensure(onProgress: (fraction: number) => void): Promise<void>;
  /** init and plan; the plan file stays in the folder for apply. Refuses to delete the data disk. */
  plan(run: TerraformRun, onEvent: (e: TerraformEvent) => void): Promise<PlannedChange[]>;
  /** Applies the plan file from the last plan(), then deletes it. */
  apply(run: TerraformRun, onEvent: (e: TerraformEvent) => void): Promise<void>;
  /** Drops the plan file. */
  discard(folder: string): Promise<void>;
  /**
   * Plans the delete, then awaits `beforeChange`, then deletes. A failure before that call changed
   * nothing. Throws NothingFoundError, before it, when the account holds none of the resources.
   */
  destroy(run: TerraformRun, onEvent: (e: TerraformEvent) => void, beforeChange: () => Promise<void>): Promise<void>;
  outputs(run: TerraformRun): Promise<Record<string, string>>;
}

// --- Targets ---------------------------------------------------------------

export interface TargetContext {
  credentials: StoredCredentials;
  record: DeploymentRecord;
  keyPair: KeyPair;
}

export interface TargetAdapter {
  id: TargetId;
  /** Checks the credentials against the provider and names the account. Throws DeployError. */
  verify(credentials: StoredCredentials): Promise<{ accountId: string; accountLabel: string }>;
  options(credentials: StoredCredentials, region: string | undefined): Promise<TargetOptions>;
  /** Target-specific settings checks, on top of the shared ones. */
  validate(settings: SettingsInput): FieldErrors;
  /**
   * Last checks and preparation before the plan: enabled APIs, name collisions, registering the SSH
   * key (DigitalOcean). Must be safe to repeat. Returns variables the preparation produced.
   */
  prepare(ctx: TargetContext): Promise<Record<string, unknown>>;
  /** Terraform variables, except extra_env, which the manager passes in the environment. */
  vars(ctx: TargetContext, prepared: Record<string, unknown>): Record<string, unknown>;
  /** Provider credentials for the Terraform process. */
  env(credentials: StoredCredentials): Record<string, string>;
  secretsOf(credentials: StoredCredentials): string[];
  /** After a destroy: removes what prepare() made outside Terraform. Best effort. */
  cleanup(ctx: TargetContext): Promise<void>;
  /** How to sign in once the machine is up. */
  ssh(record: DeploymentRecord): { host: string; port: number; user: string };
  /** Plain names for resource types, such as { aws_instance: "Server" }. */
  resourceLabels: Record<string, string>;
  pricingUrl: string | null;
  /** The commands (run over SSH) that print the first-boot log. null when the log is Terraform's. */
  bootLogCommand: string | null;
}

// --- SSH and the steps after apply -----------------------------------------

export interface SshTarget {
  host: string;
  port: number;
  user: string;
  auth: { privateKey: string; passphrase?: string } | { password: string };
  /** Refuse any other host key. null accepts the first and reports it through onHostKey. */
  hostKey: string | null;
  onHostKey?: (fingerprint: string) => void;
}

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface Ssh {
  /** Connects, runs one command, disconnects. Throws DeployError on connection failure. */
  exec(target: SshTarget, command: string, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<ExecResult>;
}

export interface ServerOnboarding {
  /**
   * `server` target: sign in with the user's password or key, check the machine (Linux, systemd,
   * root or passwordless sudo, free ports 80 and 443, memory) and install the app's public key.
   */
  connect(input: {
    credentials: Extract<Credentials, { target: "server" }>;
    /** Contents of the picked key file, when that is the auth. */
    privateKey?: string;
    appKey: KeyPair;
    product: Product;
  }): Promise<ConnectOutcome & { hostKey?: string }>;
  /**
   * Stops the product's containers and leaves its data, then takes the app's public key off the
   * server again. Awaits `beforeChange` once signed in, before anything is stopped.
   */
  stopServer(target: SshTarget, product: Product, publicKey: string, beforeChange: () => Promise<void>): Promise<void>;
}

export interface FinishUpdate {
  publicIp: string;
  dnsState: "waiting" | "proxied" | "resolved" | "wrong";
  dnsFound: string[];
  installState: "pending" | "active" | "done" | "failed";
  installLines: string[];
  siteState: "pending" | "active" | "done" | "failed";
  setupUrl: string | null;
}

/** What the site is and where, and so whose answers at its name count. */
export interface Site {
  /** What answers there. */
  product: Product;
  domain: string;
  publicIp: string;
  /**
   * The name must resolve to publicIp or to Cloudflare's proxy (clouds). Without it (a server the user has, perhaps behind a
   * proxy), another address also counts once the server itself holds a certificate for the domain.
   */
  exactAddress: boolean;
}

/** Where a name leads: `unknown` when nobody could say. */
export type ProxyLead = "proxy" | "elsewhere" | "unknown";

export interface Finisher {
  /**
   * Follows a new machine until the site answers: DNS, boot log, setup link, certificate, health.
   * Calls onUpdate on every change. Resolves when the product's health address answers 200 and the name
   * leads to this machine (see Site); throws DeployError when the install failed or a wait ran out;
   * stops on `signal`.
   */
  follow(input: Site & {
    /** The firewall lets only Cloudflare and this computer in. */
    limited?: boolean;
    ssh: SshTarget;
    bootLogCommand: string | null;
    /** Run the installed bootstrap.sh again first, and follow that run's log instead. */
    rerunInstall: boolean;
    signal: AbortSignal;
    onUpdate: (u: FinishUpdate) => void;
  }): Promise<void>;
  /** Reads the newest setup link; with `restart`, restarts the product first. null: owner exists. */
  setupLink(ssh: SshTarget, site: Site, restart: boolean): Promise<string | null>;
  /** The public IPv4 address a server is reached at, asked from the server itself; null when unknown. */
  serverIpv4(ssh: SshTarget): Promise<string | null>;
  /** This computer's public IPv4 address. */
  publicIpv4(): Promise<string>;
  /** Whether the public name leads to Cloudflare's proxy and nowhere else. */
  proxyLead(domain: string): Promise<ProxyLead>;
  /** Whether the site answers at Cloudflare, whatever address this computer remembers. Tries for about a minute. */
  opensThroughProxy(site: Pick<Site, "domain" | "product">, signal?: AbortSignal): Promise<boolean>;
  /**
   * Waits, for as long as it takes, until the site has opened through Cloudflare for so long that nobody
   * should remember an older address any more.
   */
  settledBehindProxy(site: Pick<Site, "domain" | "product">, signal: AbortSignal): Promise<void>;
}

export type { Choice, WorkosAddress };
