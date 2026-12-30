// The behaviour behind every DeployerApi method, free of Electron so that it can be tested with fakes.
//
// Three rules hold it together:
// - One operation at a time per deployment (rt.busy, taken before the first await). Following a new
//   machine until its site answers is not an operation: DNS can take hours, so whatever needs the
//   server meanwhile stops the follow, and settle() starts it again.
// - A deployment with resources keeps its edits (settings, client secret, release) in rt.pending, and
//   the record keeps describing what the server runs. apply() writes them just before Terraform
//   starts. The templates in the folder are the server's own as well, except from the planning of an
//   upgrade until its apply: restTemplates() sees to that before anything else uses them.
// - What is saved is never more optimistic than the cloud: hasResources before an apply, SSH "open"
//   before opening and until after closing, not applied while anything is being changed, "removing"
//   from just before a delete changes anything until all of it is gone. A delete that fails earlier
//   leaves the deployment as it was.
//
// The limit to Cloudflare's addresses comes last and goes first: the firewall closes only once the site
// has opened through the proxy (watchWeb), and opens in the apply, before syncDns() touches the record.
import { randomUUID } from "node:crypto";
import { isIPv4 } from "node:net";
import { isDeepStrictEqual } from "node:util";
import type {
  AppInfo, ConnectOutcome, Credentials, DeploymentSettings, DeploymentView, DnsCredentials, DnsHost, DnsProviderId, DnsZone, FieldErrors, Finishing, PlanReview, ProductId,
  Result, SavedKeys, SettingsInput, SourceView, TargetId, UserError,
} from "../shared/contract";
import { ANSWER_FIELD, answerField, DNS_NAMES } from "../shared/contract";
import { CLOUDFLARE_IPV4 } from "../dns/cloudflare-ranges";
import { secretsOf as dnsSecretsOf } from "../dns/common";
import { isPublicIpv4 } from "../dns/public-ip";
import { nextStep, removeOwn, sameName } from "../dns/record";
import { CATALOG, DEPLOYER, DRAFTMESH, infoOf, isBuiltIn, missingAnswers, productOf, type Product } from "../products";
import { InvalidSource } from "../engine/source";
import {
  DeployError, NothingFoundError,
  type DeploymentRecord, type DeploymentSecrets, type DeploymentStore, type DnsProvider, type Finisher, type ManagedDns, type PlannedChange, type ServerOnboarding, type Site,
  type Release, type Shelf, type Source, type SshTarget, type StoredCredentials, type TargetAdapter, type Terraform, type TerraformRun, type WorkosSetup,
} from "../shared/internal";
import { wordingFor } from "../shared/wording";
import { workosAddresses } from "../signin/workos";
import type { Calls } from "./ipc";
import { LINKS } from "./links";
import type { Picker } from "./picker";
import { createResourceSteps, type ResourceSteps } from "./progress";
import { createRedactor } from "./redact";
import {
  canAbandon, canDiscard, canUpgrade, hasDnsLeft, isBehindProxy, isFirewallOnly, isLimited, isMachine, labeller, nextProduct, oldRecords, toReview, toView, wantsLimit,
  type Runtime,
} from "./view";

export interface ManagerDeps {
  store: DeploymentStore;
  /** Where DraftMesh and the Deployer come from. */
  source: Source;
  shelf: Shelf;
  terraform: Terraform;
  targets: Record<TargetId, TargetAdapter>;
  dns: Record<DnsProviderId, DnsProvider>;
  workos: WorkosSetup;
  detectDns(domain: string): Promise<DnsProviderId | "other" | null>;
  onboarding: ServerOnboarding;
  finisher: Finisher;
  validateSettings(target: TargetId, input: SettingsInput, product: Product): FieldErrors;
  /** The server's own settings, beside the ones Terraform sets. */
  extraEnv(record: DeploymentRecord, clientSecret: string | undefined, secretAnswers?: Record<string, string>): Record<string, string>;
  awsProfiles(): Promise<string[]>;
  picker: Picker;
  resolve4(host: string): Promise<string[]>;
  /** The IPv4 ranges Cloudflare connects from, as it publishes them now; null when they can't be had. */
  cloudflareRanges(): Promise<string[] | null>;
  edition: AppInfo["edition"];
  version: string;
  platform: AppInfo["platform"];
  canRemember(): boolean;
  openExternal(url: string): Promise<void>;
  copyText(text: string): void;
  revealFolder(path: string): Promise<void>;
  now(): Date;
  onChange(view: DeploymentView): void;
  onRemoved(id: string): void;
}

export interface Manager extends Calls {
  /** Something is being changed or removed right now: quitting would leave it half done. */
  critical(): boolean;
  /** Stops everything and waits for it. */
  shutdown(): Promise<void>;
  /** Resolves when nothing runs for this deployment any more (for tests). */
  idle(id: string): Promise<void>;
}

interface Entry extends Runtime {
  busy: boolean;
  job: Promise<void> | null;
  abort: AbortController | null;
  follow: { abort: AbortController; done: Promise<void> } | null;
  /** Sees to the limit to Cloudflare while the deployment is at rest (watchWeb). */
  watch: { abort: AbortController; done: Promise<void> } | null;
  saving: Promise<void>;
  /** The user has said, in this session, what the recorded client secret is (or that there is none). */
  secretKnown: boolean;
  secretAsked: boolean;
}

class InvalidSettings extends DeployError {
  constructor(user: UserError, readonly fields: FieldErrors) {
    super(user);
  }
}

const refuse = (title: string, hint: string): DeployError => new DeployError({ title, hint });

const ALLOW = "Allow this computer";
const OPEN = "Open to everyone";
/** How long until the app looks again whether a limited site still goes through Cloudflare. */
const LOOK_AGAIN = 10 * 60_000;
const interrupted = ({ target }: DeploymentRecord): UserError => ({
  title: "The last change did not finish.",
  hint: `Some of it may already ${target === "server" ? "be on your server" : "exist in your account"}. Review and deploy again to complete it, or delete the deployment.`,
});
const removalInterrupted = ({ target }: DeploymentRecord): UserError => ({
  title: "The deployment was not completely deleted.",
  hint: target === "server"
    ? "Delete it again to finish. If the server no longer exists, remove the deployment from the list instead."
    : "What is left may still cost money. Delete it again to remove the rest.",
});

/** An address that leads to a server no longer yours can end up at somebody else's. */
const dnsLeftError = (left: ManagedDns[], running = false): UserError => ({
  title: running ? "The address record of the old name is still there." : "The server is deleted, but its address record is not.",
  hint: `${left.map((own) => `The A record for ${own.domain} at ${DNS_NAMES[own.provider]} still leads to ${own.ip}.`).join(" ")} Delete it there, or connect again and let the app try once more.`,
});

type Account = { accountId: string; accountLabel: string };

/** Accounts are compared by id. A record from before ids were kept has only the label to go by. */
function isRecordedAccount({ accountId, accountLabel }: DeploymentRecord, account: Account): boolean {
  if (accountId !== null) return accountId === account.accountId;
  return accountLabel === account.accountLabel || /^Account (\d+)\b/.exec(accountLabel ?? "")?.[1] === account.accountId;
}

/** What the record keeps of the release a server is built from. The token goes with the other secrets. */
const pinned = ({ repository, branch, commit, token, definition }: Release, { definition: before }: Pick<DeploymentRecord, "definition">) =>
  ({ releaseCommit: commit, repository, branch, privateRepository: token !== undefined, definition: definition ?? before });

const sameHost = (a: DeploymentRecord["server"], b: { host: string }): boolean => a?.host.toLowerCase() === b.host.toLowerCase();

export function createManager(deps: ManagerDeps): Manager {
  const { store, shelf, terraform, finisher } = deps;
  const wording = wordingFor(deps.edition);
  const entries = new Map<string, Entry>();
  let closing = false;

  // --- State -----------------------------------------------------------------

  const adapterOf = (rt: Entry): TargetAdapter => deps.targets[rt.record.target];
  /** Where a product comes from. One that was taken off the shelf has no deployments left that could ask. */
  const sourceOf = (product: ProductId): Source => {
    if (isBuiltIn(product)) return deps.source;
    const found = shelf.source(product);
    if (!found) throw refuse("This product is no longer in the Deployer.", "Add its repository again, then try once more.");
    return found;
  };
  /** The newest of a deployment's product. Its files may be gone when somebody tidied up by hand: then there is just no update. */
  const newestOf = ({ record }: Pick<Entry, "record">): ReturnType<Source["latest"]> =>
    (isBuiltIn(record.product) ? deps.source : shelf.source(record.product))?.latest() ?? { repository: record.repository, branch: record.branch, commit: null };
  const viewOf = (rt: Entry): DeploymentView => toView(rt, newestOf(rt));
  /** As the texts call its source. */
  const sourceName = (product: ProductId): string => (isBuiltIn(product) ? DRAFTMESH.name : shelf.source(product)?.latest().definition?.name ?? product);
  const comingProduct = (rt: Entry): Product => nextProduct(rt, newestOf(rt));
  const isCloud = (rt: Entry): boolean => rt.record.target !== "server";
  const emit = (rt: Entry): void => {
    if (entries.get(rt.record.id) === rt) deps.onChange(viewOf(rt));
  };

  /** Saves one after another, so that a late host key cannot undo a newer change. */
  function save(rt: Entry, patch: Partial<DeploymentRecord>): Promise<void> {
    const saved = rt.saving.then(async () => {
      const next = { ...rt.record, ...patch };
      await store.save(next);
      rt.record = next;
    });
    rt.saving = saved.catch(() => undefined);
    return saved;
  }

  async function credentialsOf(rt: Entry): Promise<StoredCredentials | null> {
    // The app's own key is on the server and in the folder: nothing to ask for again.
    if (rt.record.target === "server") return rt.record.server ? { target: "server" } : null;
    return (await store.secrets(rt.record.id)).credentials ?? null;
  }

  async function needCredentials(rt: Entry): Promise<StoredCredentials> {
    const credentials = await credentialsOf(rt);
    if (!credentials) throw refuse("You are not connected.", "Go to the connect step and sign in again, then retry.");
    return credentials;
  }

  async function refreshSecretKinds(rt: Entry): Promise<void> {
    const { id, server, target } = rt.record;
    rt.credentials = target === "server" ? (server ? "remembered" : "missing") : await store.secretsKind(id);
    const { oidcClientSecret, answers, dns } = await store.secrets(id);
    rt.hasClientSecret = Boolean(oidcClientSecret);
    rt.answered = Object.keys(answers ?? {});
    rt.dnsConnected = Object.keys(dns ?? {}) as DnsProviderId[];
    rt.limitable = await store.canLimitWeb(id);
  }

  /** Undoes the refresh of an upgrade that was not carried out, so that the folder holds what the server runs. */
  async function restTemplates(rt: Entry): Promise<void> {
    if (rt.record.hasResources) await store.settleTemplates(rt.record.id);
    rt.limitable = await store.canLimitWeb(rt.record.id);
  }

  function entryFor(record: DeploymentRecord): Entry {
    return {
      record, pending: null, planned: null, stage: "draft", progress: [], review: null, finishing: null, error: null,
      problem: null, credentials: "missing", dnsConnected: [], hasClientSecret: false, answered: [], options: null, setupUrl: null, givenUp: false, busy: false, job: null,
      limitable: false, web: null, abort: null, follow: null, watch: null, saving: Promise.resolve(), secretKnown: false, secretAsked: false,
    };
  }

  /** Puts the stage at what the record says. */
  function settle(rt: Entry): void {
    const { hasResources, applied, ready, removing } = rt.record;
    rt.planned = null;
    rt.review = null;
    rt.progress = [];
    rt.error = null;
    if (hasDnsLeft(rt.record)) {
      rt.stage = "failed";
      rt.error = dnsLeftError(rt.record.dnsRecords);
    } else if (!hasResources) rt.stage = "draft";
    else if (removing || !applied) {
      rt.stage = "failed";
      rt.error = (removing ? removalInterrupted : interrupted)(rt.record);
    } else if (ready) {
      rt.stage = "ready";
      if (rt.setupUrl) rt.finishing ??= finishingFor(rt, "done");
      watchWeb(rt);
    } else return startFollow(rt);
    emit(rt);
  }

  /** The record itself has nothing wrong with it, so a "failed" stage only reports the last attempt. */
  const isSound = ({ record }: Entry): boolean => !record.hasResources || (record.applied && record.ready && !record.removing);

  function notRemoving({ record }: Entry): void {
    if (record.removing) throw refuse("This deployment is being deleted.", removalInterrupted(record).hint);
    if (hasDnsLeft(record)) throw refuse("This deployment is deleted.", dnsLeftError(record.dnsRecords).hint);
  }

  /** A second installation on one server would replace the first one, over the same documents. */
  function notTaken(rt: Entry, server: DeploymentRecord["server"]): void {
    if (!server) return;
    for (const { record, stage } of entries.values()) {
      if (record.id !== rt.record.id && (record.hasResources || stage === "applying") && sameHost(record.server, server)) {
        throw refuse(`${server.host} already runs another deployment from your list.`, "Open that deployment to change it, or use another server.");
      }
    }
  }

  /**
   * Asks the provider whose account this is, just before Terraform uses it: the name of an AWS
   * profile stays the same when it is pointed at another account.
   */
  async function verifyAccount(rt: Entry): Promise<void> {
    if (!isCloud(rt)) return;
    const { hasResources, accountId, accountLabel } = rt.record;
    const account = await adapterOf(rt).verify(await needCredentials(rt));
    if (!isRecordedAccount(rt.record, account) && (hasResources || accountId !== null)) {
      throw refuse(
        "This is a different account.",
        hasResources
          ? `The deployment lives in "${accountLabel}", but your sign-in details are now for "${account.accountLabel}". Connect with the original account.`
          : `You connected "${accountLabel}", but your sign-in details are now for "${account.accountLabel}". Go to the connect step and connect again.`,
      );
    }
    if (accountId === null) await save(rt, account);
  }

  // --- Errors ----------------------------------------------------------------

  async function toUserError(rt: Entry | null, error: unknown, submitted: string[] = []): Promise<UserError> {
    const secrets = [...submitted];
    if (rt) {
      if (rt.setupUrl) secrets.push(rt.setupUrl);
      if (rt.pending?.clientSecret) secrets.push(rt.pending.clientSecret);
      secrets.push(...Object.values(rt.pending?.answers ?? {}).filter(Boolean));
      if (rt.pending?.release?.token) secrets.push(rt.pending.release.token);
      try {
        const { credentials, oidcClientSecret, answers, gitToken, dns } = await store.secrets(rt.record.id);
        secrets.push(...Object.values(answers ?? {}));
        if (gitToken) secrets.push(gitToken);
        for (const details of Object.values(dns ?? {})) secrets.push(...dnsSecretsOf(details));
        if (oidcClientSecret) secrets.push(oidcClientSecret);
        secrets.push((await store.keyPair(rt.record.id)).privateKey);
        if (credentials) secrets.push(...adapterOf(rt).secretsOf(credentials));
      } catch {
        // Redact with what we have.
      }
    }
    const redactor = createRedactor(secrets);
    const redact = (text: string): string => wording(redactor(text));
    if (!(error instanceof DeployError)) {
      return {
        title: "Something unexpected went wrong.",
        hint: "Try again. If it keeps happening, restart the app.",
        ...(error instanceof Error && error.message ? { detail: redactor(error.message).slice(0, 2000) } : {}),
      };
    }
    const { title, hint, detail } = error.user;
    return { title: redact(title), hint: redact(hint), ...(detail ? { detail: redactor(detail) } : {}) };
  }

  /** Explains a failure over SSH that the firewall causes: it is closed, or open to an address we no longer have. */
  async function withAddressHint(rt: Entry, error: unknown): Promise<unknown> {
    if (!isCloud(rt) || !(error instanceof DeployError)) return error;
    const { sshCidr } = rt.record;
    const reason = sshCidr === ""
      ? "Remote access to the server is turned off."
      : await finisher.publicIpv4().then(
        (ip) => (`${ip}/32` === sshCidr ? null : "Your internet address has changed since remote access was allowed."),
        () => null,
      );
    const hints = [
      ...(reason ? [`${reason} Choose "${ALLOW}", then try again.`] : []),
      ...(isLimited(rt.record) ? [`The server lets only Cloudflare in. If ${rt.record.settings.domain} no longer goes through Cloudflare, choose "${OPEN}".`] : []),
    ];
    return hints.length > 0 ? new DeployError({ ...error.user, hint: [error.user.hint, ...hints].join(" ") }) : error;
  }

  // --- Operations ------------------------------------------------------------

  function take(id: string): Entry {
    const rt = entries.get(id);
    if (!rt) throw refuse("This deployment is no longer in the list.", "Go back to the list and choose another one.");
    if (closing) throw refuse("The app is closing.", "Open it again to continue.");
    if (rt.busy) throw refuse("This deployment is busy.", "Wait until the current step has finished, then try again.");
    rt.busy = true;
    clearProblem(rt);
    return rt;
  }

  function clearProblem(rt: Entry): void {
    if (!rt.problem) return;
    rt.problem = null;
    emit(rt);
  }

  /** Keeps a failure in the view too: the user may have left the screen that asked. */
  function keepProblem<T>(rt: Entry | null, result: Result<T>): Result<T> {
    if (rt && !result.ok) {
      rt.problem = result.error;
      emit(rt);
    }
    return result;
  }

  const failed = async (rt: Entry | null, error: unknown, submitted?: string[]): Promise<Result<never>> => ({
    ok: false,
    error: await toUserError(rt, error, submitted),
    ...(error instanceof InvalidSettings || error instanceof InvalidSource ? { fields: error.fields } : {}),
  });

  /**
   * An operation the caller waits for. `submitted` collects secrets the store does not have yet;
   * `keep` shows a failure in the view as well.
   */
  async function run<T>(id: string, body: (rt: Entry, submitted: string[]) => Promise<T>, keep = false): Promise<Result<T>> {
    let rt: Entry | null = null;
    const submitted: string[] = [];
    try {
      await loaded;
      rt = take(id);
      const work = body(rt, submitted);
      rt.job = work.then(() => undefined, () => undefined);
      return { ok: true, value: await work };
    } catch (error) {
      const result = await failed(rt, error, submitted);
      return keep ? keepProblem(rt, result) : result;
    } finally {
      if (rt) {
        rt.busy = false;
        rt.job = null;
      }
    }
  }

  /** An operation that answers once `check` has passed; its outcome shows in the view. */
  async function start(id: string, check: (rt: Entry) => Promise<void>, job: (rt: Entry, signal: AbortSignal) => Promise<void>): Promise<Result<null>> {
    let rt: Entry | null = null;
    try {
      await loaded;
      rt = take(id);
      await check(rt);
      if (closing) throw refuse("The app is closing.", "Open it again to continue.");
    } catch (error) {
      const result = await failed(rt, error);
      if (rt) rt.busy = false;
      return result;
    }
    const entry = rt;
    const abort = new AbortController();
    entry.abort = abort;
    entry.job = job(entry, abort.signal)
      .catch(async (error: unknown) => {
        const user = await toUserError(entry, error);
        if (entry.stage === "planning") await restTemplates(entry).catch(() => undefined);
        entry.planned = null;
        entry.review = null;
        entry.progress = entry.progress.map((s) => (s.state === "active" ? { ...s, state: "failed" } : s));
        entry.stage = "failed";
        entry.error = user;
      })
      .finally(() => {
        entry.busy = false;
        entry.abort = null;
        entry.job = null;
        emit(entry);
      });
    return { ok: true, value: null };
  }

  // --- Following a new machine -----------------------------------------------

  async function sshTarget(rt: Entry): Promise<SshTarget> {
    const { privateKey } = await store.keyPair(rt.record.id);
    return {
      ...adapterOf(rt).ssh(rt.record),
      auth: { privateKey },
      // Read at each connection: once the first one has pinned the key, the others must match it.
      get hostKey() {
        return rt.record.hostKey;
      },
      onHostKey(fingerprint) {
        if (rt.record.hostKey) return;
        rt.record = { ...rt.record, hostKey: fingerprint };
        save(rt, { hostKey: fingerprint }).catch(() => undefined);
      },
    };
  }

  const siteOrigin = (rt: Entry): string => `https://${rt.record.settings.domain}`;

  /** null also means "used": the finisher takes the link back once there is an owner. */
  function takeSetupUrl(rt: Entry, link: string | null): boolean {
    rt.setupUrl = link && URL.canParse(link) && new URL(link).origin === siteOrigin(rt) ? link : null;
    return rt.setupUrl !== null;
  }

  /** On a cloud the app knows the address for sure; the user's own server may be behind another one. */
  const siteOf = (rt: Entry): Site => ({
    product: productOf(rt.record),
    domain: rt.record.settings.domain, publicIp: rt.record.outputs?.publicIp ?? "", exactAddress: isCloud(rt),
  });

  const isAutomatic = ({ record: { settings } }: Entry): boolean => settings.dnsZone !== "" || settings.dnsHost !== null;

  function finishingFor(rt: Entry, state: "pending" | "done"): Finishing {
    return {
      publicIp: rt.record.outputs?.publicIp ?? "",
      dns: { automatic: isAutomatic(rt), host: rt.record.settings.dnsHost, problem: null, state: state === "done" ? "resolved" : "waiting", found: [] },
      install: { state, lines: [] },
      site: { state },
      setupLinkReady: rt.setupUrl !== null,
    };
  }

  function startFollow(rt: Entry): void {
    if (closing) return;
    const abort = new AbortController();
    rt.stage = "finishing";
    rt.error = null;
    rt.progress = [];
    rt.finishing = finishingFor(rt, "pending");
    const follow = { abort, done: Promise.resolve() };
    rt.follow = follow;
    const current = (): boolean => rt.follow === follow;
    const noteInstall = (installFailed: boolean): void => {
      if (rt.record.installFailed === installFailed) return;
      rt.record = { ...rt.record, installFailed };
      save(rt, { installFailed }).catch(() => undefined);
    };
    follow.done = (async () => {
      try {
        // First, or a resolver could look too early and remember that there is no such name.
        const dnsProblem = await syncDns(rt, abort.signal);
        if (!current()) return;
        if (dnsProblem) {
          rt.finishing = { ...rt.finishing!, dns: { ...rt.finishing!.dns, problem: dnsProblem } };
          emit(rt);
        }
        const redact = createRedactor([(await store.keyPair(rt.record.id)).privateKey]);
        await finisher.follow({
          ...siteOf(rt),
          limited: isLimited(rt.record),
          ssh: await sshTarget(rt),
          bootLogCommand: adapterOf(rt).bootLogCommand,
          rerunInstall: rt.record.installFailed,
          signal: abort.signal,
          onUpdate(u) {
            if (!current()) return;
            if (u.installState === "failed" || u.installState === "done") noteInstall(u.installState === "failed");
            rt.finishing = {
              publicIp: u.publicIp,
              dns: { automatic: isAutomatic(rt), host: rt.record.settings.dnsHost, problem: dnsProblem, state: u.dnsState, found: u.dnsFound },
              install: { state: u.installState, lines: u.installLines.map((line) => wording(redact(line))) },
              site: { state: u.siteState },
              setupLinkReady: takeSetupUrl(rt, u.setupUrl),
            };
            emit(rt);
          },
        });
        if (!current()) return;
        await save(rt, { ready: true, installFailed: false });
        rt.limitable = await store.canLimitWeb(rt.record.id);
        if (!current()) return;
        rt.stage = "ready";
      } catch (error) {
        const user = await toUserError(rt, await withAddressHint(rt, error));
        await rt.saving;
        if (!current()) return;
        rt.stage = "failed";
        rt.error = user;
      }
      rt.follow = null;
      if (rt.stage === "ready") watchWeb(rt);
      emit(rt);
    })();
    emit(rt);
  }

  async function stopFollow(rt: Entry): Promise<void> {
    const { follow } = rt;
    rt.follow = null;
    follow?.abort.abort();
    await follow?.done;
  }

  // --- The limit to Cloudflare's addresses --------------------------------------

  const needsUpdate = (): DeployError => refuse("This server needs an update before it can be limited.", "Install the update first, then try again.");

  /** Plans and makes a change of the firewall, and of nothing else. */
  async function changeFirewall(
    rt: Entry, patch: Partial<Pick<DeploymentRecord, "sshCidr" | "webLimit" | "webSelf" | "webCheck">>, signal: AbortSignal, before: () => Promise<void> | void = () => undefined,
  ): Promise<void> {
    await restTemplates(rt);
    // Terraform would only warn, and the record would then claim a limit that is not there.
    if (patch.webLimit && patch.webLimit.length > 0 && !rt.limitable) throw needsUpdate();
    const tfRun = await buildRun(rt, { ...rt.record, ...patch }, await store.secrets(rt.record.id), false, signal);
    const changes = await terraform.plan(tfRun, () => undefined);
    if (!changes.every(isFirewallOnly)) {
      await terraform.discard(tfRun.folder);
      throw refuse(
        "This would change more than the firewall, so nothing was changed.",
        "The server has other changes waiting, such as an update. Review and deploy those first, then try again.",
      );
    }
    await before();
    if (changes.length > 0) await terraform.apply(tfRun, () => undefined);
    else await terraform.discard(tfRun.folder);
  }

  /** What the user wants, in the settings the server runs with and in edits that wait. */
  async function wishLimit(rt: Entry, onlyCloudflare: boolean): Promise<void> {
    if (rt.pending?.settings) rt.pending = { ...rt.pending, settings: { ...rt.pending.settings, onlyCloudflare } };
    if (rt.record.settings.onlyCloudflare !== onlyCloudflare) await save(rt, { settings: { ...rt.record.settings, onlyCloudflare } });
  }

  const EVERYONE = { webLimit: [], webSelf: "", webCheck: false };

  /** Closes the firewall to everyone but Cloudflare, looks whether the site still opens, and opens it again if not. */
  async function limitWeb(rt: Entry, signal: AbortSignal): Promise<void> {
    const { settings: { domain }, webLimit: ranges, webSelf, webCheck } = rt.record;
    await needClientSecret(rt, rt.record.settings);
    await ensureTools(() => undefined);
    const webLimit = await deps.cloudflareRanges() ?? (ranges.length > 0 ? ranges : [...CLOUDFLARE_IPV4].sort());
    const limited = { webLimit, webSelf: "" };
    let started = false;
    try {
      // Saved first: whatever happens from here on, the next start of the app checks the site, and opens it if need be.
      await changeFirewall(rt, limited, signal, async () => {
        await save(rt, { ...limited, webCheck: true });
        started = true;
      });
    } catch (error) {
      // Half of a change could keep Cloudflare out as well.
      if (started && !signal.aborted) {
        const before = ranges.length > 0 ? { webLimit: ranges, webSelf, webCheck } : EVERYONE;
        await changeFirewall(rt, before, signal).then(() => save(rt, before)).catch(() => undefined);
      }
      throw error;
    }
    if (await finisher.opensThroughProxy(siteOf(rt), signal)) return save(rt, { webCheck: false });
    await changeFirewall(rt, EVERYONE, signal);
    await save(rt, EVERYONE);
    await wishLimit(rt, false);
    throw refuse(
      "The site did not open with only Cloudflare let in, so everyone can connect to the server again.",
      `Check that ${domain} goes through Cloudflare's proxy and opens in your browser, then turn the limit on again.`,
    );
  }

  /** The limit is on, and the site has opened with it. */
  const limitHolds = ({ record }: Entry): boolean => isLimited(record) && !record.webCheck;

  /** limitWeb() as an operation of its own. Never rejects. The caller has made sure that nothing else runs. */
  function startLimit(rt: Entry): Promise<void> {
    const abort = new AbortController();
    Object.assign(rt, { busy: true, abort, web: "changing", problem: null });
    emit(rt);
    rt.job = limitWeb(rt, abort.signal)
      .then(() => { rt.web = null; }, async (error: unknown) => {
        const problem = abort.signal.aborted ? null : await toUserError(rt, error);
        Object.assign(rt, { problem, web: isLimited(rt.record) ? null : "stuck" });
      })
      .finally(() => {
        Object.assign(rt, { busy: false, abort: null, job: null });
        if (limitHolds(rt)) watchWeb(rt);
        emit(rt);
      });
    return rt.job;
  }

  /** Brings the limit on, or checks it after a deployment. One that holds is only looked at, now and then; `update` renews its list. */
  function watchWeb(rt: Entry, update = false): void {
    rt.watch?.abort.abort();
    rt.watch = null;
    const wanted = !closing && wantsLimit(rt.record, rt.record.settings) && (isLimited(rt.record) || rt.limitable);
    // What the last look found stands until the next one.
    if (!wanted || !limitHolds(rt)) rt.web = null;
    if (!wanted) return;
    const { domain } = rt.record.settings;
    const abort = new AbortController();
    const { signal } = abort;
    const look = async (): Promise<void> => {
      const [lead, ranges] = await Promise.all([finisher.proxyLead(domain), deps.cloudflareRanges()]);
      if (signal.aborted) return;
      const { web } = rt;
      if (lead === "elsewhere") rt.web = "bypassed";
      else if (lead === "proxy" || web !== "bypassed") rt.web = ranges?.some((range) => !rt.record.webLimit.includes(range)) ? "outdated" : null;
      if (rt.web !== web) emit(rt);
      const timer = setTimeout(() => void look().catch(() => undefined), LOOK_AGAIN);
      timer.unref();
      signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    };
    const done = (async () => {
      if (limitHolds(rt) && !update) return look();
      if (!isLimited(rt.record)) await finisher.settledBehindProxy(siteOf(rt), signal);
      // A request of the user goes first. If it leaves the deployment at rest elsewhere, settle() starts another watch.
      while (rt.busy && !signal.aborted) await Promise.all([rt.job, new Promise((later) => setTimeout(later, 20))]);
      if (signal.aborted || rt.stage !== "ready" || rt.credentials === "missing") return;
      await startLimit(rt);
    })().catch(() => undefined);
    rt.watch = { abort, done };
  }

  // --- Address records at a DNS provider ---------------------------------------

  const dnsCredentials = async (rt: Entry, provider: DnsProviderId) => (await store.secrets(rt.record.id)).dns?.[provider] ?? null;

  /** The app has made this record, for the address the server has. */
  const isWritten = ({ record: { dnsRecords, outputs } }: Entry, host: DnsHost, domain: string): boolean =>
    dnsRecords.some((own) => own.written && sameName(own, host, domain) && own.ip === outputs?.publicIp && own.proxied === host.proxied);

  const notConnected = (provider: DnsProviderId): DeployError =>
    refuse(`The app is not connected to ${DNS_NAMES[provider]}.`, "Go to the address step in the settings and connect again.");

  /** What a deploy would do to the address record; null when nothing. */
  async function planDns(rt: Entry, { domain, dnsHost }: DeploymentSettings, signal: AbortSignal): Promise<PlanReview["dns"]> {
    if (!dnsHost) return null;
    const { outputs, server, dnsRecords } = rt.record;
    const { provider, proxied } = dnsHost;
    const write = { provider, domain, replaces: null, proxied, proxyOnly: false };
    try {
      const credentials = await dnsCredentials(rt, provider);
      if (!credentials) throw notConnected(provider);
      const ip = outputs?.publicIp ?? (isIPv4(server?.host ?? "") ? server!.host : null);
      const step = await nextStep(deps.dns[provider], { credentials, signal }, dnsHost, domain, ip, dnsRecords);
      if (step.kind === "update") return { ...write, replaces: step.replaces, proxyOnly: step.proxyOnly };
      // Terraform's own record is there now, and this plan deletes it.
      const { settings } = rt.record;
      return step.kind === "create" || (settings.dnsZone !== "" && settings.domain === domain) ? write : null;
    } catch (error) {
      signal.throwIfAborted();
      // The record is there already: expired details must not stand in the way of an update.
      if (isWritten(rt, dnsHost, domain)) return null;
      throw error;
    }
  }

  /**
   * Makes the name lead to the server, and deletes the records of names it had before. Safe to repeat.
   * Never fails the deployment: returns what went wrong, and the user can still add the record by hand.
   */
  async function syncDns(rt: Entry, signal: AbortSignal): Promise<UserError | null> {
    const { settings: { domain, dnsHost }, outputs } = rt.record;
    let problem: UserError | null = null;
    if (dnsHost) {
      try {
        await writeDns(rt, dnsHost, domain, outputs?.publicIp ?? "", signal);
      } catch (error) {
        signal.throwIfAborted();
        problem = await toUserError(rt, error);
      }
    }
    for (const own of rt.record.dnsRecords.filter((o) => o.domain !== domain)) {
      // Kept on a failure: the view shows it (oldRecords), and the user can try again.
      await removeDns(rt, own, false, signal).catch(() => signal.throwIfAborted());
    }
    return problem;
  }

  async function writeDns(rt: Entry, host: DnsHost, domain: string, ip: string, signal: AbortSignal): Promise<void> {
    const provider = deps.dns[host.provider];
    const credentials = await dnsCredentials(rt, host.provider);
    if (!credentials) {
      if (isWritten(rt, host, domain)) return;
      throw notConnected(host.provider);
    }
    if (!isPublicIpv4(ip)) {
      throw refuse("The app could not find your server's public address.", "Add the record yourself, with the address people reach the server at.");
    }
    const call = { credentials, signal };
    const step = await nextStep(provider, call, host, domain, ip, rt.record.dnsRecords);
    const mine: ManagedDns = { provider: host.provider, zone: host.zone, domain, ip, proxied: host.proxied, written: false };
    const isMine = (own: ManagedDns): boolean => sameName(own, host, domain) && own.ip === ip;
    if (step.kind === "update" && step.replaces !== null && step.replaces !== rt.record.dnsReplaces) {
      throw refuse(
        `${domain} already leads to ${step.replaces}.`,
        "That is not what the plan you agreed to said, so the app left the record alone. Choose to change the settings and check the plan again, or change the record yourself.",
      );
    }
    const before = rt.record.dnsRecords;
    /** The user agreed to one change, not to the same one again later. */
    const settled = { dnsReplaces: null, dnsProxyAgreed: false };
    if (step.kind === "update" && step.proxyOnly) {
      // The address is right. Somebody may have changed the proxy on purpose, as while the site gets its certificate.
      // The plan may not have known yet that the address it named was the server's own.
      const agreed = rt.record.dnsProxyAgreed || rt.record.dnsReplaces === step.record.value;
      if (agreed) await provider.update(call, host.zone, domain, step.record, ip, host.proxied);
      // Whether the record is the app's own stays as it was.
      const proxied = agreed ? host.proxied : !host.proxied;
      return save(rt, { dnsRecords: before.map((own) => (isMine(own) ? { ...own, proxied } : own)), ...settled });
    }
    const written = { dnsRecords: [...before.filter((own) => !sameName(own, host, domain)), { ...mine, written: true }], ...settled };
    if (step.kind === "none") {
      // A record the user made by hand is right as it is, and stays theirs.
      return save(rt, before.some((own) => isMine(own) && own.written) ? written : settled);
    }
    // Before the write: a record made just before a crash must still be known.
    await save(rt, { dnsRecords: [...before.filter((own) => !isMine(own)), mine] });
    if (signal.aborted) {
      await save(rt, { dnsRecords: before });
      signal.throwIfAborted();
    }
    try {
      if (step.kind === "create") await provider.create(call, host.zone, domain, ip, host.proxied);
      else await provider.update(call, host.zone, domain, step.record, ip, host.proxied);
    } catch (error) {
      signal.throwIfAborted();
      // Only the answer may have been lost. If nothing was written, a record the user now adds by hand is theirs.
      const now = await nextStep(provider, call, host, domain, ip, before).catch(() => null);
      signal.throwIfAborted();
      if (now?.kind !== "none") {
        if (now !== null) await save(rt, { dnsRecords: before });
        throw error;
      }
    }
    await save(rt, written);
  }

  /** Another deployment is at the same name and address, as when the user deleted this one and set the server up again. */
  const isInUse = (rt: Entry, own: ManagedDns): boolean => [...entries.values()].some(({ record, stage }) =>
    record.id !== rt.record.id && (record.hasResources || stage === "applying") && record.settings.domain === own.domain
    // Before its first deployment is through, only a server the user has can be known to have this address.
    && (record.outputs ? record.outputs.publicIp === own.ip : record.server !== null && (record.server.host === own.ip || sameHost(rt.record.server, record.server))));

  /** `asked`: the user wants the record that is there gone, whoever made it. */
  async function removeDns(rt: Entry, own: ManagedDns, asked: boolean, signal?: AbortSignal): Promise<void> {
    if (!isInUse(rt, own)) {
      const credentials = await dnsCredentials(rt, own.provider);
      if (!credentials) throw notConnected(own.provider);
      const gone = await removeOwn(deps.dns[own.provider], { credentials, ...(signal ? { signal } : {}) }, own, asked);
      if (!gone) throw refuse("The app is not sure that it made this record.", "If you don't need it any more, let the app delete it.");
    }
    await save(rt, { dnsRecords: rt.record.dnsRecords.filter((o) => o !== own) });
  }

  /** Deletes these records. One that cannot be deleted stays in the record, for the user to see. */
  async function clearDns(rt: Entry, owned: ManagedDns[], asked: boolean, signal?: AbortSignal): Promise<void> {
    let detail: string | undefined;
    for (const own of owned) {
      try {
        await removeDns(rt, own, asked, signal);
      } catch (error) {
        const { title, hint } = await toUserError(rt, error);
        detail = `${title} ${hint}`;
      }
    }
    const left = rt.record.dnsRecords.filter((own) => owned.includes(own));
    if (left.length > 0) throw new DeployError({ ...dnsLeftError(left, rt.record.hasResources), ...(detail ? { detail } : {}) });
  }

  // --- Terraform -------------------------------------------------------------

  /** What a plan or destroy runs with, for the recorded account only. `prepare`: also make the provider ready for a plan. */
  async function buildRun(
    rt: Entry, record: DeploymentRecord, { oidcClientSecret: clientSecret, answers = {}, gitToken }: Pick<DeploymentSecrets, "oidcClientSecret" | "answers" | "gitToken">,
    prepare: boolean, signal?: AbortSignal,
  ): Promise<TerraformRun> {
    const adapter = adapterOf(rt);
    const credentials = await needCredentials(rt);
    await verifyAccount(rt);
    const keyPair = await store.keyPair(record.id);
    const ctx = { credentials, record, keyPair };
    const vars = adapter.vars(ctx, prepare ? await adapter.prepare(ctx) : {});
    return {
      root: record.target,
      folder: store.folder(record.id),
      vars,
      env: {
        ...adapter.env(credentials),
        TF_VAR_extra_env: JSON.stringify(deps.extraEnv(record, clientSecret, answers)),
        ...(record.privateRepository && gitToken ? { TF_VAR_git_token: gitToken } : {}),
      },
      redact: [...adapter.secretsOf(credentials), ...(clientSecret ? [clientSecret] : []), ...(gitToken ? [gitToken] : []), ...Object.values(answers), keyPair.privateKey],
      ...(signal ? { signal } : {}),
    };
  }

  /** With the edits that are not deployed yet. */
  const secretAnswersOf = async (rt: Entry): Promise<Record<string, string>> => ({ ...(await store.secrets(rt.record.id)).answers, ...rt.pending?.answers });
  const clientSecretOf = async (rt: Entry): Promise<string | undefined> => (await store.secrets(rt.record.id)).oidcClientSecret;

  /** What the next deployment builds, with the token to read it. Throws when something is missing for that. */
  async function releaseFor(rt: Entry): Promise<Release> {
    const { hasResources, repository, branch, releaseCommit: commit, privateRepository } = rt.record;
    const recorded = { repository, branch, commit };
    const isRelease = (rt.pending?.settings ?? rt.record.settings).image.kind === "release";
    if (!isRelease) return recorded;
    if (rt.pending?.release) return rt.pending.release;
    // Nothing runs yet, so a draft gets the newest.
    const source = sourceOf(rt.record.product);
    if (!hasResources) return source.release();
    if (source.latest().repository === repository) {
      // The old token may have expired, and a new machine has to download again.
      const { token } = source.release();
      return { ...recorded, ...(token ? { token } : {}) };
    }
    if (!privateRepository) return recorded;
    const { gitToken: token } = await store.secrets(rt.record.id);
    if (!token) {
      throw refuse("The access token for this server's repository is not on this computer any more.", `Install the update, which comes from the repository you use now. Or choose ${repository} in the ${sourceName(rt.record.product)} source settings again.`);
    }
    return { ...recorded, token };
  }

  /** Better now than after the server has been paid for. */
  async function checkRelease(rt: Entry): Promise<void> {
    const release = await releaseFor(rt);
    const { image } = rt.pending?.settings ?? rt.record.settings;
    if (rt.record.product !== DEPLOYER.id || image.kind !== "release" || (rt.record.applied && release.commit === rt.record.releaseCommit)) return;
    if (await deps.source.hasDeployer(release) === false) {
      throw refuse("This version of DraftMesh does not contain the Deployer.", `Bring ${release.repository} up to date with the public DraftMesh repository, check for updates under Products, and try again.`);
    }
  }

  function setSteps(rt: Entry, steps: [id: string, label: string][], active: string, note?: string): void {
    const at = steps.findIndex(([id]) => id === active);
    rt.progress = steps.map(([id, label], i) => ({
      id, label, state: i < at ? "done" : i === at ? "active" : "pending", ...(id === active && note ? { note } : {}),
    }));
    emit(rt);
  }

  const following = (rt: Entry, steps: ResourceSteps) => {
    const show = (): void => {
      rt.progress = steps.steps();
      emit(rt);
    };
    show();
    return { onEvent: (e: Parameters<ResourceSteps["onEvent"]>[0]) => (steps.onEvent(e), show()), show };
  };

  /** Runs `work` with one step per kind of resource. */
  async function withResourceSteps(rt: Entry, planned: PlannedChange[], work: (onEvent: ResourceSteps["onEvent"]) => Promise<void>): Promise<void> {
    const steps = createResourceSteps(labeller(rt.record, adapterOf(rt)), planned);
    const { onEvent, show } = following(rt, steps);
    try {
      await work(onEvent);
      steps.finish();
    } catch (error) {
      steps.fail();
      throw error;
    } finally {
      show();
    }
  }

  const ensureTools = (onPercent: (note: string) => void): Promise<void> => {
    let last = "";
    return terraform.ensure((fraction) => {
      const note = `${Math.floor(fraction * 100)}%`;
      if (note !== last) onPercent((last = note));
    });
  };

  async function readOutputs(rt: Entry, tfRun: TerraformRun): Promise<{ publicIp: string; url: string }> {
    const outputs = await terraform.outputs(tfRun);
    const url = siteOrigin(rt);
    if (isCloud(rt)) {
      if (!isIPv4(outputs.public_ip ?? "")) throw refuse("The new server's address could not be read.", "Review and deploy again; what exists already is kept.");
      return { publicIp: outputs.public_ip!, url };
    }
    // The install is done by now, so not finding the address must not undo it: the name given is the last resort.
    const host = rt.record.server?.host ?? "";
    const publicIp = await finisher.serverIpv4(await sshTarget(rt)).catch(() => null)
      ?? (isIPv4(host) ? host : (await deps.resolve4(host).catch(() => []))[0] ?? host);
    return { publicIp, url };
  }

  // --- Plan and apply --------------------------------------------------------

  /** Refuses to plan a sign-in whose secret this computer no longer has: it would lock everyone out. */
  async function needClientSecret(rt: Entry, settings: DeploymentSettings): Promise<void> {
    const { kind } = settings.signIn;
    if (kind === "builtin" || rt.pending?.clientSecret || (await clientSecretOf(rt))) return;
    if (kind === "workos") {
      throw new InvalidSettings({
        title: "The WorkOS API key is not on this computer.",
        hint: "Go to the sign-in settings, enter it and save. The server can't sign anyone in without it.",
      }, { clientSecret: "Enter the API key." });
    }
    if (rt.secretKnown || rt.pending?.secretKnown) return;
    rt.secretAsked = true;
    const message = "Enter the client secret again.";
    throw new InvalidSettings({
      title: "The client secret for your sign-in provider is not on this computer any more.",
      hint: "Go to the sign-in settings, enter it again and save. If your provider gave you none, save with the field empty.",
    }, { clientSecret: message });
  }

  /** What WorkOS sign-in needs beyond well-formed settings: without either, the server would not start. */
  async function workosNeeds(rt: Entry, { signIn, clientSecret }: SettingsInput): Promise<FieldErrors> {
    if (signIn.kind !== "workos") return {};
    // The image of an earlier release may lack the WorkOS package.
    if (rt.record.settings.signIn.kind !== "workos" && rt.pending?.release === undefined && canUpgrade(rt.record, newestOf(rt).commit)) {
      return { signIn: "This server runs an earlier version. Update it first, then choose WorkOS." };
    }
    return clientSecret ?? rt.pending?.clientSecret ?? (await clientSecretOf(rt)) ? {} : { clientSecret: "Enter the API key." };
  }

  async function checkPlan(rt: Entry): Promise<void> {
    notRemoving(rt);
    notTaken(rt, rt.record.server);
    await needCredentials(rt);
    const settings = rt.pending?.settings ?? rt.record.settings;
    const product = comingProduct(rt);
    const fields = {
      ...deps.validateSettings(rt.record.target, settings, product),
      ...Object.fromEntries(missingAnswers(product, await secretAnswersOf(rt)).map((id) => [answerField(id), "This needs an answer."])),
    };
    if (Object.keys(fields).length > 0) {
      throw new InvalidSettings({ title: "Some settings still need your attention.", hint: "Go back to the settings and correct them." }, fields);
    }
    await needClientSecret(rt, settings);
    await releaseFor(rt);
    const { dnsHost, domain } = settings;
    if (dnsHost && !isWritten(rt, dnsHost, domain) && !(await dnsCredentials(rt, dnsHost.provider))) {
      throw new InvalidSettings(notConnected(dnsHost.provider).user, { dnsHost: `Connect to ${DNS_NAMES[dnsHost.provider]} again.` });
    }
  }

  async function monthlyPrice(rt: Entry, settings: DeploymentSettings): Promise<number | null> {
    if (!isCloud(rt)) return null;
    const priceIn = (sizes = rt.options?.sizes) => sizes?.find((s) => s.value === settings.size)?.monthlyUsd;
    try {
      return priceIn() ?? priceIn((await adapterOf(rt).options(await needCredentials(rt), settings.region)).sizes) ?? null;
    } catch {
      return null;
    }
  }

  /** The addresses WorkOS still needs. A deployment that finished with these settings had them. */
  async function planWorkos(rt: Entry, settings: DeploymentSettings): Promise<PlanReview["workos"]> {
    const wanted = workosAddresses(settings);
    if (wanted.length === 0) return null;
    const { record, pending } = rt;
    const before = JSON.stringify(workosAddresses(record.settings));
    const sameAccount = pending?.clientSecret === undefined && record.settings.signIn.kind === "workos" && settings.signIn.kind === "workos"
      && record.settings.signIn.clientId === settings.signIn.clientId;
    if (record.applied && sameAccount && before === JSON.stringify(wanted)) return null;
    const found = await deps.workos.check(pending?.clientSecret ?? (await clientSecretOf(rt)) ?? "", wanted);
    return found.add.length + found.byHand.length > 0 ? found : null;
  }

  async function planJob(rt: Entry, signal: AbortSignal): Promise<void> {
    await stopFollow(rt);
    const steps: [string, string][] = [
      ["tools", "Getting the deployment tool ready"],
      ["check", isCloud(rt) ? "Checking your account" : "Checking the settings"],
      ["plan", "Working out what will change"],
    ];
    Object.assign(rt, { stage: "planning", error: null, review: null, planned: null, finishing: null });
    setSteps(rt, steps, "tools");
    await restTemplates(rt);
    if (rt.pending?.release !== undefined) {
      await store.refreshTemplates(rt.record.id);
      rt.limitable = await store.canLimitWeb(rt.record.id);
    }
    await ensureTools((note) => setSteps(rt, steps, "tools", note));

    setSteps(rt, steps, "check");
    const settings = rt.pending?.settings ?? rt.record.settings;
    await checkRelease(rt);
    const release = await releaseFor(rt);
    // SSH is needed until the first deployment has finished; afterwards it stays as the user left it.
    const wantsSsh = isCloud(rt) && (!rt.record.outputs || rt.record.sshCidr !== "");
    const sshCidr = wantsSsh ? `${await finisher.publicIpv4()}/32` : rt.record.sshCidr;
    // Under a new name, or without the proxy, the site must open the usual way first.
    const staysLimited = isLimited(rt.record) && wantsLimit(rt.record, settings) && settings.domain === rt.record.settings.domain;
    const webLimit = staysLimited ? await deps.cloudflareRanges() ?? rt.record.webLimit : [];
    const webSelf = staysLimited && sshCidr === "" ? `${await finisher.publicIpv4()}/32` : "";
    const candidate = { settings, ...pinned(release, rt.record), sshCidr, webLimit, webSelf };
    const secrets = { oidcClientSecret: rt.pending?.clientSecret ?? (await clientSecretOf(rt)), answers: await secretAnswersOf(rt), gitToken: release.token };
    const tfRun = await buildRun(rt, { ...rt.record, ...candidate }, secrets, true, signal);
    const dns = await planDns(rt, settings, signal);
    const workos = await planWorkos(rt, settings);

    setSteps(rt, steps, "plan");
    const changes = await terraform.plan(tfRun, () => undefined);
    if (changes.length === 0 && dns === null && workos === null && rt.record.hasResources) return adopt(rt, tfRun, release, candidate);

    const monthlyUsd = await monthlyPrice(rt, settings);
    rt.planned = { run: tfRun, changes, dns, workos, settings, release, sshCidr, webLimit, webSelf };
    rt.review = toReview(changes, labeller(rt.record, adapterOf(rt)), monthlyUsd, adapterOf(rt).pricingUrl, dns, workos);
    rt.progress = [];
    rt.stage = "review";
  }

  async function commitPending(rt: Entry, release: Release, patch: Partial<DeploymentRecord>): Promise<void> {
    if ((release.token ?? "") !== ((await store.secrets(rt.record.id)).gitToken ?? "")) await store.setGitToken(rt.record.id, release.token ?? "");
    if (rt.pending?.clientSecret !== undefined) {
      await store.setClientSecret(rt.record.id, rt.pending.clientSecret);
      await refreshSecretKinds(rt);
    }
    if (rt.pending?.answers) {
      await store.setAnswers(rt.record.id, rt.pending.answers);
      await refreshSecretKinds(rt);
    }
    await save(rt, patch);
    rt.secretKnown ||= rt.pending?.secretKnown ?? false;
    rt.pending = null;
  }

  /** Before an apply starts: from here on, a DNS record at this address may be the deployment's own. */
  const attempting = ({ attemptedDns }: DeploymentRecord, { domain, dnsZone }: DeploymentSettings) => ({
    attemptedDns: [...(attemptedDns ?? []).filter((own) => own.domain !== domain || own.dnsZone !== dnsZone), { domain, dnsZone }],
  });
  /** What a finished apply leaves in the record. */
  const deployed = ({ settings: { domain, dnsZone } }: DeploymentRecord) =>
    ({ applied: true, everApplied: true, deployedDns: { domain, dnsZone }, attemptedDns: null });

  /** The plan is empty: what exists already is what was asked for. */
  async function adopt(rt: Entry, tfRun: TerraformRun, release: Release, candidate: Partial<DeploymentRecord>): Promise<void> {
    await commitPending(rt, release, candidate);
    if (rt.record.applied) {
      await terraform.discard(tfRun.folder);
      await save(rt, deployed(rt.record));
    } else {
      // An apply was cut short after its last resource. This one records the outputs.
      await save(rt, attempting(rt.record, rt.record.settings));
      await terraform.apply(tfRun, () => undefined);
      await save(rt, { outputs: await readOutputs(rt, tfRun), ...deployed(rt.record), ready: false });
    }
    settle(rt);
  }

  async function applyJob(rt: Entry, signal: AbortSignal): Promise<void> {
    const { run: planRun, changes, settings, release, sshCidr, webLimit, webSelf, dns, workos } = rt.planned!;
    const newMachine = changes.some((c) => isMachine(c) && (c.action === "create" || c.action === "replace"));
    rt.planned = null;
    rt.review = null;
    rt.stage = "applying";
    rt.setupUrl = null;
    rt.givenUp = false;
    emit(rt);
    // First, and before anything is recorded: a server that starts without them lets nobody sign in.
    if (workos && workos.add.length > 0) await deps.workos.add(rt.pending?.clientSecret ?? (await clientSecretOf(rt)) ?? "", workos.add);
    await commitPending(rt, release, {
      settings, ...pinned(release, rt.record), sshCidr, webLimit, webSelf, webCheck: webLimit.length > 0, hasResources: true, applied: false, ready: false, ...attempting(rt.record, settings),
      dnsReplaces: dns?.replaces ?? null,
      dnsProxyAgreed: dns?.proxyOnly ?? false,
      ...(newMachine ? { hostKey: null, installFailed: false } : {}),
    });
    await store.settleTemplates(rt.record.id).catch(() => undefined);
    const tfRun = { ...planRun, signal };
    await withResourceSteps(rt, changes, (onEvent) => terraform.apply(tfRun, onEvent));
    await save(rt, { outputs: await readOutputs(rt, tfRun), ...deployed(rt.record) });
    settle(rt);
  }

  // --- Connect and settings --------------------------------------------------

  /** After the user changed something: the reviewed plan is stale, and an old failure is beside the point. */
  async function afterEdit(rt: Entry): Promise<void> {
    if (rt.stage === "review") {
      await terraform.discard(store.folder(rt.record.id));
      await restTemplates(rt);
      settle(rt);
    } else if (rt.stage === "failed" && isSound(rt)) settle(rt);
    else emit(rt);
  }

  async function connectCloud(rt: Entry, credentials: Exclude<Credentials, { target: "server" }>, remember: boolean, everywhere: boolean, submitted: string[]): Promise<ConnectOutcome> {
    if (remember && !deps.canRemember()) {
      throw refuse("This computer cannot store your sign-in details safely.", "Turn off the option to remember them, and connect again.");
    }
    let accepted: StoredCredentials;
    if (credentials.target === "gcp") {
      const serviceAccountJson = await deps.picker.read(credentials.keyFileRef);
      submitted.push(serviceAccountJson);
      accepted = { target: "gcp", serviceAccountJson };
    } else {
      if (credentials.target === "digitalocean") submitted.push(credentials.token);
      else if (credentials.kind === "keys") submitted.push(credentials.secretAccessKey, credentials.sessionToken ?? "");
      accepted = credentials;
    }
    const outcome = await acceptCloud(rt, accepted, remember, everywhere);
    if (credentials.target === "gcp") deps.picker.release(credentials.keyFileRef);
    return outcome;
  }

  /** Checks the details and keeps them for this deployment and, if asked, for the others that had the same ones. */
  async function acceptCloud(rt: Entry, accepted: StoredCredentials, remember: boolean, everywhere: boolean): Promise<ConnectOutcome> {
    const account = await adapterOf(rt).verify(accepted);
    const { accountId, accountLabel } = account;
    const recorded = rt.record;
    if (recorded.hasResources && !isRecordedAccount(recorded, account)) {
      throw refuse(
        "This is a different account.",
        `The deployment lives in "${recorded.accountLabel}", but these details are for "${accountLabel}". Connect with the original account.`,
      );
    }
    const others = everywhere ? await sharing(rt, cloudKey) : [];
    await store.setCredentials(rt.record.id, accepted, remember);
    if (recorded.accountId !== accountId || recorded.accountLabel !== accountLabel) await save(rt, { accountId, accountLabel });
    rt.options = null;
    for (const other of others) {
      // Another account can't manage what this one has, so it keeps its details.
      if (!isRecordedAccount(other.record, account)) continue;
      const { id } = other.record;
      const kept = (await store.secretsKind(id)) === "remembered";
      if (!entries.has(id)) continue;
      await store.setCredentials(id, accepted, kept);
      other.options = null;
      await refreshSecretKinds(other);
      emit(other);
      // What runs there now looks after this itself.
      if (!other.busy) retryWatch(other);
    }
    return { kind: "connected", accountLabel };
  }

  /** Checks the details for a DNS provider and keeps them, as acceptCloud(). */
  async function acceptDns(rt: Entry, credentials: DnsCredentials, remember: boolean, everywhere: boolean): Promise<DnsZone[]> {
    const { provider } = credentials;
    const zones = await deps.dns[provider].zones({ credentials });
    const others = everywhere ? await sharing(rt, dnsKey(provider)) : [];
    await store.setDnsCredentials(rt.record.id, credentials, remember);
    await refreshSecretKinds(rt);
    emit(rt);
    for (const other of others) {
      const { id, settings, dnsRecords } = other.record;
      // These may be for another account: a deployment keeps its details when they don't reach its zone.
      const used = [settings.dnsHost, other.pending?.settings?.dnsHost, ...dnsRecords].filter((host) => host?.provider === provider);
      if (!used.every((host) => zones.some((zone) => zone.id === host!.zone.id))) continue;
      const kept = await store.remembersDns(id, provider);
      if (!entries.has(id)) continue;
      await store.setDnsCredentials(id, credentials, kept);
      await refreshSecretKinds(other);
      emit(other);
    }
    return zones;
  }

  async function connected(rt: Entry): Promise<void> {
    await refreshSecretKinds(rt);
    await afterEdit(rt);
    retryWatch(rt);
  }

  /** It may have stopped for want of the new details. */
  function retryWatch(rt: Entry): void {
    if (rt.stage !== "ready" || limitHolds(rt)) return;
    watchWeb(rt);
    emit(rt);
  }

  // --- Sign-in details that several deployments use ----------------------------
  // Each deployment keeps its own copy. That way one can be deleted, or get its own details, without the others.

  type KeyOf = (rt: Entry) => Promise<StoredCredentials | DnsCredentials | null>;
  const cloudKey: KeyOf = async (rt) => (isCloud(rt) ? credentialsOf(rt) : null);
  const dnsKey = (provider: DnsProviderId): KeyOf => (rt) => dnsCredentials(rt, provider);

  /** The other deployments with the same details. */
  async function sharing(rt: Entry, keyOf: KeyOf): Promise<Entry[]> {
    const mine = await keyOf(rt);
    if (!mine) return [];
    const same: Entry[] = [];
    for (const other of [...entries.values()]) if (other !== rt && isDeepStrictEqual(await keyOf(other), mine)) same.push(other);
    return same;
  }

  const nameOf = (rt: Entry): string => rt.record.settings.domain || `a ${viewOf(rt).about.name} server without an address`;

  /** The deployment whose saved details the user picked. */
  function lender(from: string): Entry {
    const rt = entries.get(from);
    if (!rt) throw keyGone();
    return rt;
  }
  const keyGone = (): DeployError => refuse("This saved key is no longer there.", "Go back and connect again, or enter a different key.");

  async function connectServer(rt: Entry, credentials: Extract<Credentials, { target: "server" }>, submitted: string[]): Promise<ConnectOutcome> {
    const host = credentials.host.trim();
    const known = sameHost(rt.record.server, { host });
    if (rt.record.hasResources && !known) {
      throw refuse(
        "This is a different server.",
        `The deployment is on ${rt.record.server?.host}. To use another server, set up a new deployment.`,
      );
    }
    const server = { host, port: credentials.port, user: credentials.user };
    notTaken(rt, server);
    const { auth } = credentials;
    let privateKey: string | undefined;
    if (auth.kind === "password") submitted.push(auth.password);
    else {
      privateKey = await deps.picker.read(auth.keyFileRef);
      submitted.push(privateKey, auth.passphrase ?? "");
    }
    const appKey = await store.keyPair(rt.record.id);
    const connect = (acceptedFingerprint = credentials.acceptedFingerprint) => deps.onboarding.connect({
      product: comingProduct(rt),
      credentials: { ...credentials, host, ...(acceptedFingerprint === undefined ? {} : { acceptedFingerprint }) },
      ...(privateKey === undefined ? {} : { privateKey }),
      appKey,
    });
    // The user confirmed this one before; only another one needs their answer.
    const pinned = known && rt.record.server?.port === credentials.port ? rt.record.hostKey : null;
    let outcome = await connect();
    if (outcome.kind === "confirmHostKey" && outcome.fingerprint === pinned) outcome = await connect(pinned);
    if (outcome.kind === "confirmHostKey") {
      const { fingerprint } = outcome;
      return { kind: "confirmHostKey", fingerprint, ...(pinned !== null && pinned !== fingerprint ? { previous: pinned } : {}) };
    }
    await save(rt, {
      server,
      hostKey: outcome.hostKey ?? credentials.acceptedFingerprint ?? pinned,
      accountLabel: outcome.accountLabel,
    });
    if (auth.kind === "keyFile") deps.picker.release(auth.keyFileRef);
    return { kind: "connected", accountLabel: outcome.accountLabel };
  }

  /** What an existing machine cannot take: it would lose the documents or strand the machine. */
  function fixedSettings(rt: Entry, next: DeploymentSettings): FieldErrors {
    if (!rt.record.hasResources || !isCloud(rt)) return {};
    const now = rt.record.settings;
    const fields: FieldErrors = {};
    const message = "This cannot change once the server exists. Set up a new deployment instead.";
    for (const key of ["name", "region", "zone"] as const) if (next[key] !== now[key]) fields[key] = message;
    // Until an apply has finished, the recorded size is only what was asked for, and may be why it failed.
    if (rt.record.everApplied && next.diskGb !== now.diskGb) {
      fields.diskGb = `The size of the documents disk cannot change once the server exists. It has ${now.diskGb} GB.`;
    }
    return fields;
  }

  // --- Start-up --------------------------------------------------------------

  const loaded = (async () => {
    for (let record of await store.list()) {
      if (record.applied && record.deployedDns === null) {
        // From before this was kept. Without it, the record the app made itself would look like someone else's.
        record = { ...record, ...deployed(record) };
      }
      const rt = entryFor(record);
      try {
        // Nothing runs an older configuration yet, so a draft simply follows the app.
        if (!record.hasResources) await store.refreshTemplates(record.id);
        // An update that was planned, but not carried out.
        else if (record.hasResources) await store.settleTemplates(record.id);
        await refreshSecretKinds(rt);
      } catch {
        // Still list it: the user must be able to see, and remove, what exists.
      }
      entries.set(record.id, rt);
      settle(rt);
    }
  })();
  loaded.catch(() => undefined);

  async function forgetEntry(rt: Entry): Promise<void> {
    const { id } = rt.record;
    rt.watch?.abort.abort();
    await store.remove(id);
    entries.delete(id);
    deps.onRemoved(id);
  }

  return {
    async appInfo() {
      return { edition: deps.edition, version: deps.version, platform: deps.platform, canRemember: deps.canRemember() };
    },

    products: async () => [DRAFTMESH, DEPLOYER, ...shelf.products()].map(infoOf),
    listedProducts: async () => [...CATALOG],

    async addProduct(input) {
      try {
        const product = await shelf.add(input);
        // It may have been here before, with servers that are still in the list.
        await loaded;
        for (const rt of entries.values()) if (rt.record.product === product.id) emit(rt);
        return { ok: true, value: infoOf(product) };
      } catch (error) {
        return failed(null, error, input.token ? [input.token] : []);
      }
    },

    async removeProduct(product) {
      try {
        await loaded;
        if (isBuiltIn(product)) throw refuse("DraftMesh can't be removed.", "It comes with the Deployer.");
        if ([...entries.values()].some(({ record }) => record.product === product)) {
          throw refuse("A deployment still uses this product.", "Delete its servers, or remove them from the list, first.");
        }
        shelf.remove(product);
        return { ok: true, value: null };
      } catch (error) {
        return failed(null, error);
      }
    },

    source: async (product) => sourceView(product),

    async saveSource(input, product = DRAFTMESH.id) {
      try {
        await sourceOf(product).save(input);
        for (const rt of entries.values()) emit(rt);
        return { ok: true, value: sourceView(product) };
      } catch (error) {
        return failed(null, error, input.token ? [input.token] : []);
      }
    },

    async checkSource(product = DRAFTMESH.id) {
      const source = sourceOf(product);
      const before = source.latest().commit;
      await source.check();
      if (source.latest().commit !== before) for (const rt of entries.values()) emit(rt);
      return sourceView(product);
    },

    async list() {
      await loaded;
      return [...entries.values()].map((rt) => viewOf(rt));
    },

    async create(target, product = DRAFTMESH.id) {
      try {
        await loaded;
        const taken = new Set([...entries.values()].filter((e) => e.record.target === target).map((e) => viewOf(e).settings.name));
        const newest = sourceOf(product).latest();
        const definition = newest.definition ?? null;
        const { signIn } = productOf({ product, definition });
        const first = product === DEPLOYER.id ? "draftmesh-deployer" : product;
        let name = first;
        for (let n = 2; taken.has(name); n += 1) name = `${first}-${n}`;
        const record: DeploymentRecord = {
          version: 1,
          id: randomUUID(),
          product,
          definition,
          target,
          createdAt: deps.now().toISOString(),
          settings: {
            domain: "", name, region: "", zone: "", size: "", diskGb: 20, dnsZone: "", dnsHost: null, onlyCloudflare: true,
            signIn: signIn.builtin || !signIn.oidc ? { kind: "builtin" } : { kind: "oidc", issuer: "", clientId: "", name: "" },
            image: { kind: "release" }, allowedNetworks: [], answers: {},
          },
          accountLabel: null,
          accountId: null,
          // Until its first plan, what the view shows.
          releaseCommit: newest.commit ?? "",
          repository: newest.repository,
          branch: newest.branch,
          privateRepository: false,
          hasResources: false,
          applied: false,
          everApplied: false,
          deployedDns: null,
          attemptedDns: null,
          dnsRecords: [],
          dnsReplaces: null,
          dnsProxyAgreed: false,
          removing: false,
          installFailed: false,
          ready: false,
          sshCidr: "",
          webLimit: [],
          webSelf: "",
          webCheck: false,
          server: null,
          hostKey: null,
          outputs: null,
        };
        const rt = entryFor(record);
        // Listed first, so that two quick calls do not pick the same name.
        entries.set(record.id, rt);
        try {
          await store.save(record);
        } catch (error) {
          entries.delete(record.id);
          throw error;
        }
        emit(rt);
        return { ok: true, value: viewOf(rt) };
      } catch (error) {
        return failed(null, error);
      }
    },

    pickFile: (purpose) => deps.picker.pick(purpose),
    awsProfiles: () => deps.awsProfiles(),

    async savedKeys(id, provider) {
      const none: SavedKeys = { offers: [], sharedWith: [] };
      await loaded;
      const rt = entries.get(id);
      if (!rt || (!provider && !isCloud(rt))) return none;
      const keyOf = provider ? dnsKey(provider) : cloudKey;
      const mine = await keyOf(rt);
      const groups: { key: unknown; holders: Entry[] }[] = [];
      for (const other of [...entries.values()]) {
        const { target, accountId, accountLabel } = other.record;
        if (!provider && target !== rt.record.target) continue;
        // Would be refused: what is there can only be managed from its own account.
        if (!provider && rt.record.hasResources && !isRecordedAccount(rt.record, { accountId: accountId ?? "", accountLabel: accountLabel ?? "" })) continue;
        const key = await keyOf(other);
        if (!key || isDeepStrictEqual(key, mine)) continue;
        const group = groups.find((g) => isDeepStrictEqual(g.key, key));
        if (group) group.holders.push(other);
        else groups.push({ key, holders: [other] });
      }
      return {
        offers: groups.map(({ holders }) => ({
          from: holders[0]!.record.id, account: provider ? null : holders[0]!.record.accountLabel, usedBy: holders.map(nameOf),
        })),
        sharedWith: (await sharing(rt, keyOf)).map(nameOf),
      };
    },

    connect: (id, credentials, remember, everywhere = false) => run(id, async (rt, submitted) => {
      if (credentials.target !== rt.record.target) throw refuse("These details are for another kind of deployment.", "Go back and connect again.");
      if (deps.edition === "server" && credentials.target === "aws" && credentials.kind === "profile") {
        throw refuse("Profiles only work in the app.", "Enter an access key instead.");
      }
      const outcome = credentials.target === "server"
        ? await connectServer(rt, credentials, submitted)
        : await connectCloud(rt, credentials, remember, everywhere, submitted);
      if (outcome.kind === "connected") {
        await connected(rt);
      }
      return outcome;
    }),

    connectSaved: (id, from, everywhere = false) => run(id, async (rt, submitted) => {
      const other = lender(from);
      const credentials = await cloudKey(other) as StoredCredentials | null;
      if (!credentials) throw keyGone();
      if (credentials.target !== rt.record.target) throw refuse("These details are for another kind of deployment.", "Go back and connect again.");
      submitted.push(...adapterOf(rt).secretsOf(credentials));
      const outcome = await acceptCloud(rt, credentials, (await store.secretsKind(from)) === "remembered", everywhere);
      await connected(rt);
      return outcome;
    }),

    /** Read-only, so it does not wait for (or block) the deployment's current operation. */
    async options(id, region) {
      let rt: Entry | null = null;
      try {
        await loaded;
        rt = entries.get(id) ?? null;
        if (!rt) throw refuse("This deployment is no longer in the list.", "Go back to the list and choose another one.");
        const value = await adapterOf(rt).options(await needCredentials(rt), (region ?? rt.record.settings.region) || undefined);
        rt.options = value;
        return { ok: true, value };
      } catch (error) {
        return failed(rt, error);
      }
    },

    saveSettings: (id, input) => run(id, async (rt, submitted) => {
      notRemoving(rt);
      const { clientSecret, secretAnswers = {}, ...settings } = input;
      if (clientSecret) submitted.push(clientSecret);
      submitted.push(...Object.values(secretAnswers).filter(Boolean));
      const product = comingProduct(rt);
      const known = new Set(product.questions.map((q) => `${q.type === "password"} ${q.id}`));
      // An answer to another question than the product has, such as one from an earlier version, is not kept.
      settings.answers = Object.fromEntries(Object.entries(settings.answers).filter(([id]) => known.has(`false ${id}`)));
      const answers = Object.fromEntries(Object.entries(secretAnswers).filter(([id]) => known.has(`true ${id}`)));
      const missing = missingAnswers(product, { ...(await secretAnswersOf(rt)), ...answers });
      const fields = {
        ...Object.fromEntries(missing.map((id) => [answerField(id), "This needs an answer."])),
        ...deps.validateSettings(rt.record.target, input, product), ...fixedSettings(rt, settings), ...(await workosNeeds(rt, input)),
      };
      if (Object.keys(fields).length > 0) {
        throw new InvalidSettings({ title: "Some settings need your attention.", hint: "Correct the marked fields, then save again." }, fields);
      }
      const secretKnown = clientSecret !== undefined || rt.secretAsked || !rt.record.hasResources ||
        rt.record.settings.signIn.kind === "builtin";
      if (rt.record.hasResources) {
        const secret = clientSecret ?? rt.pending?.clientSecret;
        rt.pending = {
          ...rt.pending, settings, ...(secretKnown ? { secretKnown } : {}), ...(secret === undefined ? {} : { clientSecret: secret }),
          ...(Object.keys(answers).length > 0 ? { answers: { ...rt.pending?.answers, ...answers } } : {}),
        };
      } else {
        rt.secretKnown = true;
        await save(rt, { settings });
        if (clientSecret !== undefined) await store.setClientSecret(id, clientSecret);
        if (Object.keys(answers).length > 0) await store.setAnswers(id, answers);
        await refreshSecretKinds(rt);
      }
      await afterEdit(rt);
      return viewOf(rt);
    }),

    detectDns: (domain) => deps.detectDns(domain),

    connectDns: (id, credentials, remember, everywhere = false) => run(id, async (rt, submitted) => {
      submitted.push(...dnsSecretsOf(credentials));
      return acceptDns(rt, credentials, remember, everywhere);
    }),

    connectDnsSaved: (id, provider, from, everywhere = false) => run(id, async (rt, submitted) => {
      const credentials = await dnsCredentials(lender(from), provider);
      if (!credentials) throw keyGone();
      submitted.push(...dnsSecretsOf(credentials));
      return acceptDns(rt, credentials, await store.remembersDns(from, provider), everywhere);
    }),

    /** As options(): read-only, whatever the deployment is doing. */
    async dnsZones(id, provider) {
      let rt: Entry | null = null;
      try {
        await loaded;
        rt = entries.get(id) ?? null;
        if (!rt) throw refuse("This deployment is no longer in the list.", "Go back to the list and choose another one.");
        const credentials = await dnsCredentials(rt, provider);
        if (!credentials) throw notConnected(provider);
        return { ok: true, value: await deps.dns[provider].zones({ credentials }) };
      } catch (error) {
        return failed(rt, error);
      }
    },

    plan: (id) => start(id, checkPlan, planJob),

    apply: (id) => start(id, async (rt) => {
      if (rt.stage !== "review" || !rt.planned) throw refuse("There is nothing to carry out yet.", "Review the changes first.");
      notRemoving(rt);
      notTaken(rt, rt.record.server);
      // Here and not in the job, so that a refusal leaves the review as it is.
      await verifyAccount(rt);
    }, applyJob),

    discardPlan: (id) => run(id, async (rt) => {
      if (!canDiscard(rt)) throw refuse("There are no changes to leave.", "Continue with the current step.");
      await terraform.discard(store.folder(id));
      // Whatever was said about the client secret went with the edits.
      rt.pending = null;
      rt.secretAsked = false;
      await restTemplates(rt);
      // Settling a deployment that is still finishing would follow it a second time.
      if (rt.stage === "ready" || rt.stage === "finishing") emit(rt);
      else settle(rt);
      return null;
    }),

    resume: (id) => run(id, async (rt) => {
      notRemoving(rt);
      if (!rt.record.applied || rt.stage !== "failed") {
        throw refuse("There is nothing to check again.", rt.record.applied ? "Wait for the current step." : "Review and deploy first.");
      }
      startFollow(rt);
      return null;
    }),

    updateDns: (id) => run(id, async (rt) => {
      if (hasDnsLeft(rt.record)) {
        await clearDns(rt, rt.record.dnsRecords, true).catch((error: unknown) => {
          settle(rt);
          throw error;
        });
        await forgetEntry(rt);
        return null;
      }
      notRemoving(rt);
      const old = oldRecords(rt.record);
      if (old.length > 0 && rt.follow === null) {
        await clearDns(rt, old, true).finally(() => emit(rt));
        return null;
      }
      if (!rt.record.applied || rt.record.ready || !["finishing", "failed"].includes(rt.stage)) {
        throw refuse("There is no address record to write right now.", "Check the plan and deploy to change it.");
      }
      await stopFollow(rt);
      startFollow(rt);
      return null;
    }),

    async openSite(id) {
      const rt = entries.get(id) ?? null;
      if (!rt?.record.applied) return keepProblem(rt, await failed(null, refuse("There is no site to open yet.", "Finish the deployment first.")));
      return openOwn(rt, siteOrigin(rt));
    },

    async openSetupLink(id) {
      const rt = entries.get(id) ?? null;
      if (!rt?.setupUrl) return keepProblem(rt, await failed(null, refuse("There is no setup link yet.", "Wait until the server has started, or get a new link.")));
      return openOwn(rt, rt.setupUrl);
    },

    renewSetupLink: (id) => run(id, async (rt) => {
      notRemoving(rt);
      if (!productOf(rt.record).ownerLink) throw refuse("This product has no setup link.", "Open the site and sign in.");
      if (!rt.record.applied || !["ready", "finishing", "failed"].includes(rt.stage)) {
        throw refuse("The server is not running yet.", "Finish the deployment first.");
      }
      if (isCloud(rt) && rt.record.sshCidr === "") {
        throw refuse("The app cannot reach the server: remote access is turned off.", `Choose "${ALLOW}", then ask for a new link again.`);
      }
      const wasFollowing = rt.follow !== null;
      await stopFollow(rt);
      try {
        const link = await finisher.setupLink(await sshTarget(rt), siteOf(rt), true)
          .catch(async (error: unknown) => { throw await withAddressHint(rt, error); });
        if (link === null) throw refuse("The server already has an owner.", "Open the site and sign in. No setup link is needed.");
        if (!takeSetupUrl(rt, link)) throw refuse("The server gave a link to another address.", "Check that the web address in the settings is the one you deployed.");
        rt.finishing = { ...(rt.finishing ?? finishingFor(rt, "done")), setupLinkReady: true };
      } finally {
        if (wasFollowing) startFollow(rt);
        else emit(rt);
      }
      return null;
    }, true),

    setSsh: (id, open) => run(id, async (rt) => {
      firewallAtRest(rt);
      if (!open && !rt.record.ready) throw refuse("Remote access is still needed to finish setting up the server.", "Turn it off once the site is up.");
      await atFirewall(rt, open ? wording("Allowing remote access from this computer") : "Turning off remote access", async (signal, changing) => {
        const sshCidr = open ? `${await finisher.publicIpv4()}/32` : "";
        await changeFirewall(rt, { sshCidr, webSelf: "" }, signal, async () => {
          changing();
          if (open) await save(rt, { sshCidr });
        });
        if (!open || rt.record.webSelf !== "") await save(rt, { sshCidr, webSelf: "" });
      });
      return null;
    }, true),

    setWebLimit: (id, on) => run(id, async (rt) => {
      firewallAtRest(rt);
      if (on) {
        if (rt.web === "bypassed") {
          watchWeb(rt);
          return null;
        }
        if (rt.stage !== "ready") throw refuse("The site has to be up first.", "Finish the deployment, then turn the limit on.");
        if (!isBehindProxy(rt.record.settings)) {
          throw refuse("The site does not go through Cloudflare's proxy.", "Let the app write the address record at Cloudflare, with the proxy on. Then try again.");
        }
        await restTemplates(rt);
        if (!rt.limitable) throw needsUpdate();
        await needCredentials(rt);
        await needClientSecret(rt, rt.record.settings);
        await wishLimit(rt, true);
        // Goes on once this request is over, without keeping the user waiting.
        watchWeb(rt, true);
        emit(rt);
        return null;
      }
      rt.watch?.abort.abort();
      // First, so that no later start of the app closes the firewall after all.
      await wishLimit(rt, false);
      emit(rt);
      if (isLimited(rt.record)) {
        await atFirewall(rt, "Letting everyone connect", async (signal, changing) => {
          await changeFirewall(rt, EVERYONE, signal, async () => {
            changing();
            // Until it is done, nobody knows what the firewall does.
            await save(rt, { webCheck: true });
          });
          await save(rt, EVERYONE);
        });
      }
      rt.web = null;
      emit(rt);
      return null;
    }, true),

    upgrade: (id) => start(id, async (rt) => {
      notRemoving(rt);
      const source = sourceOf(rt.record.product);
      if (!canUpgrade(rt.record, source.latest().commit)) throw refuse("There is no newer release to install.", "This deployment already runs the newest one the app knows.");
      const before = rt.pending;
      rt.pending = { ...before, release: source.release() };
      await checkPlan(rt).catch((error: unknown) => {
        // A question that is new in this version can only be answered while the version stays chosen.
        const asks = error instanceof InvalidSettings && Object.keys(error.fields).some((field) => field.startsWith(ANSWER_FIELD));
        if (!asks) rt.pending = before;
        emit(rt);
        throw error;
      });
    }, planJob),

    destroy: (id, confirmDomain) => start(id, async (rt) => {
      if (!rt.record.hasResources) throw refuse("There is nothing to delete.", "Remove the deployment from the list instead.");
      if (confirmDomain !== viewOf(rt).settings.domain) throw refuse("The web address does not match.", "Type the deployment's web address exactly as shown.");
      await needCredentials(rt);
      await verifyAccount(rt);
    }, async (rt, signal) => {
      const before = { stage: rt.stage, error: rt.error, progress: rt.progress };
      await stopFollow(rt);
      await terraform.discard(store.folder(id));
      await restTemplates(rt).catch(() => undefined);
      Object.assign(rt, { stage: "removing", error: null, review: null, planned: null, progress: [], givenUp: false });
      emit(rt);
      const cloud = isCloud(rt);
      const markRemoving = async (): Promise<void> => {
        await save(rt, { removing: true, applied: false });
        Object.assign(rt, { pending: null, finishing: null, setupUrl: null });
      };
      try {
        if (cloud) {
          await ensureTools(() => undefined);
          const tfRun = await buildRun(rt, rt.record, await store.secrets(id), false, signal);
          await withResourceSteps(rt, [], (onEvent) => terraform.destroy(tfRun, onEvent, markRemoving));
        } else {
          setSteps(rt, [["stop", `Stopping ${productOf(rt.record).name} on the server`]], "stop");
          await deps.onboarding.stopServer(await sshTarget(rt), productOf(rt.record), (await store.keyPair(id)).publicKey, markRemoving);
        }
      } catch (error) {
        // There is nothing to go back to when all of it is gone.
        const vanished = cloud && error instanceof NothingFoundError;
        if (vanished) await markRemoving();
        rt.givenUp = vanished || !cloud;
        if (rt.record.removing) throw error;
        // Nothing was touched, so nothing has failed but this request.
        const result = await failed(rt, error);
        // The plan of a review is gone, and a follow has to be started again.
        if (before.stage === "review" || before.stage === "finishing") settle(rt);
        else Object.assign(rt, before);
        keepProblem(rt, result);
        return;
      }
      if (cloud) await cleanup(rt);
      await save(rt, {
        hasResources: false, removing: false, ready: false, everApplied: false, deployedDns: null, attemptedDns: null,
        installFailed: false, outputs: null, ...(cloud ? { sshCidr: "", hostKey: null, ...EVERYONE } : {}),
      });
      await clearDns(rt, rt.record.dnsRecords, false, signal);
      await forgetEntry(rt);
    }),

    forget: (id, abandon) => run(id, async (rt) => {
      if (rt.record.hasResources && !(abandon === true && canAbandon(rt))) {
        throw refuse("This deployment still has a server.", "Delete the server first; that also removes it from the list.");
      }
      const wasFollowing = rt.follow !== null;
      await stopFollow(rt);
      // A late save would bring the folder back.
      await rt.saving;
      try {
        await cleanup(rt);
        await forgetEntry(rt);
      } catch (error) {
        if (wasFollowing) startFollow(rt);
        throw error;
      }
      return null;
    }),

    async copyText(text) {
      deps.copyText(text);
    },
    openLink: (link) => deps.openExternal(LINKS[link]),
    async revealFolder(id) {
      await loaded;
      if (entries.has(id)) await deps.revealFolder(store.folder(id));
    },

    critical: () => [...entries.values()].some((rt) => rt.stage === "applying" || rt.stage === "removing" || rt.web === "changing"),

    async shutdown() {
      closing = true;
      await Promise.all([...entries.values()].map(async (rt) => {
        rt.abort?.abort();
        rt.watch?.abort.abort();
        await Promise.all([stopFollow(rt), rt.job, rt.watch?.done]);
      }));
    },

    async idle(id) {
      await loaded;
      for (let rt = entries.get(id); rt && (rt.job || rt.follow); rt = entries.get(id)) await (rt.job ?? rt.follow?.done);
      for (let watch = entries.get(id)?.watch, last; watch && watch !== last; watch = entries.get(id)?.watch) {
        last = watch;
        await watch.done;
      }
    },
  };

  function sourceView(product: ProductId = DRAFTMESH.id): SourceView {
    const view = sourceOf(product).view();
    return { product, ...view, problem: view.problem && { title: wording(view.problem.title), hint: wording(view.problem.hint) } };
  }

  function firewallAtRest(rt: Entry): void {
    notRemoving(rt);
    if (!isCloud(rt)) throw refuse("This server's firewall is yours to manage.", "The app does not change it.");
    if (!rt.record.applied || !["ready", "finishing", "failed"].includes(rt.stage)) {
      throw refuse("The firewall cannot be changed right now.", rt.stage === "review" ? "Carry out or leave the reviewed changes first." : "Finish the deployment first.");
    }
  }

  /** Shows a change of the firewall as steps, and puts the deployment back where it was. */
  async function atFirewall(rt: Entry, label: string, work: (signal: AbortSignal, changing: () => void) => Promise<void>): Promise<void> {
    await needCredentials(rt);
    await needClientSecret(rt, rt.record.settings);
    const wasFollowing = rt.follow !== null;
    await stopFollow(rt);
    const before = { stage: rt.stage, error: rt.error, progress: rt.progress };
    const steps: [string, string][] = [["check", "Checking the firewall"], ["firewall", label]];
    const abort = new AbortController();
    rt.abort = abort;
    let done = false;
    try {
      rt.stage = "applying";
      rt.error = null;
      setSteps(rt, steps, "check");
      await ensureTools(() => undefined);
      await work(abort.signal, () => setSteps(rt, steps, "firewall"));
      done = true;
    } finally {
      rt.abort = null;
      Object.assign(rt, before);
      if (wasFollowing || (done && !rt.record.ready)) startFollow(rt);
      else emit(rt);
    }
  }

  /** Removes what prepare() registered outside Terraform. Best effort. */
  async function cleanup(rt: Entry): Promise<void> {
    try {
      const credentials = isCloud(rt) ? await credentialsOf(rt) : null;
      if (credentials) await adapterOf(rt).cleanup({ credentials, record: rt.record, keyPair: await store.keyPair(rt.record.id) });
    } catch {
      // An unused public key left in the account does no harm.
    }
  }

  async function openOwn(rt: Entry, link: string): Promise<Result<null>> {
    clearProblem(rt);
    try {
      const url = new URL(link);
      if (url.protocol !== "https:" || url.origin !== siteOrigin(rt)) throw refuse("This link does not belong to your site.", "Get a new link, then try again.");
      await deps.openExternal(url.href);
      return { ok: true, value: null };
    } catch (error) {
      return keepProblem(rt, await failed(rt, error));
    }
  }
}
