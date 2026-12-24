// The behaviour behind every DeployerApi method, free of Electron so that it can be tested with fakes.
//
// Three rules hold it together:
// - One operation at a time per deployment (rt.busy, taken before the first await). Following a new
//   machine until its site answers is not an operation: DNS can take hours, so whatever needs the
//   server meanwhile stops the follow, and settle() starts it again.
// - A deployment with resources keeps its edits (settings, client secret, release) in rt.pending, and
//   the record keeps describing what the server runs. apply() writes them just before Terraform
//   starts. The one thing a discarded upgrade cannot take back is the refreshed templates; if those
//   would change the server, setSsh() sees more than a firewall change in its plan and refuses.
// - What is saved is never more optimistic than the cloud: hasResources before an apply, SSH "open"
//   before opening and until after closing, not applied while anything is being changed, "removing"
//   from just before a delete changes anything until all of it is gone. A delete that fails earlier
//   leaves the deployment as it was.
import { randomUUID } from "node:crypto";
import { isIPv4 } from "node:net";
import type {
  AppInfo, ConnectOutcome, Credentials, DeploymentSettings, DeploymentView, FieldErrors, Finishing, Result, SettingsInput,
  TargetId, UserError,
} from "../shared/contract";
import {
  DeployError, NothingFoundError,
  type DeploymentRecord, type DeploymentStore, type Finisher, type PlannedChange, type ServerOnboarding, type Site,
  type SshTarget, type StoredCredentials, type TargetAdapter, type Terraform, type TerraformRun,
} from "../shared/internal";
import type { Calls } from "./ipc";
import { LINKS } from "./links";
import type { Picker } from "./picker";
import { createResourceSteps, type ResourceSteps } from "./progress";
import { createRedactor } from "./redact";
import { canAbandon, canDiscard, canUpgrade, isFirewallOnly, isMachine, labeller, toReview, toView, type Runtime } from "./view";

export interface ManagerDeps {
  store: DeploymentStore;
  terraform: Terraform;
  targets: Record<TargetId, TargetAdapter>;
  onboarding: ServerOnboarding;
  finisher: Finisher;
  validateSettings(target: TargetId, input: SettingsInput): FieldErrors;
  extraEnv(settings: DeploymentSettings, clientSecret: string | undefined): Record<string, string>;
  awsProfiles(): Promise<string[]>;
  picker: Picker;
  resolve4(host: string): Promise<string[]>;
  version: string;
  platform: AppInfo["platform"];
  releaseCommit: string;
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

type Account = { accountId: string; accountLabel: string };

/** Accounts are compared by id. A record from before ids were kept has only the label to go by. */
function isRecordedAccount({ accountId, accountLabel }: DeploymentRecord, account: Account): boolean {
  if (accountId !== null) return accountId === account.accountId;
  return accountLabel === account.accountLabel || /^Account (\d+)\b/.exec(accountLabel ?? "")?.[1] === account.accountId;
}

const sameHost = (a: DeploymentRecord["server"], b: { host: string }): boolean => a?.host.toLowerCase() === b.host.toLowerCase();

export function createManager(deps: ManagerDeps): Manager {
  const { store, terraform, finisher } = deps;
  const entries = new Map<string, Entry>();
  let closing = false;

  // --- State -----------------------------------------------------------------

  const adapterOf = (rt: Entry): TargetAdapter => deps.targets[rt.record.target];
  const isCloud = (rt: Entry): boolean => rt.record.target !== "server";
  const emit = (rt: Entry): void => {
    if (entries.get(rt.record.id) === rt) deps.onChange(toView(rt, deps.releaseCommit));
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
    rt.hasClientSecret = Boolean((await store.secrets(id)).oidcClientSecret);
  }

  function entryFor(record: DeploymentRecord): Entry {
    return {
      record, pending: null, planned: null, stage: "draft", progress: [], review: null, finishing: null, error: null,
      problem: null, credentials: "missing", hasClientSecret: false, options: null, setupUrl: null, givenUp: false, busy: false, job: null,
      abort: null, follow: null, saving: Promise.resolve(), secretKnown: false, secretAsked: false,
    };
  }

  /** Puts the stage at what the record says. */
  function settle(rt: Entry): void {
    const { hasResources, applied, ready, removing } = rt.record;
    rt.planned = null;
    rt.review = null;
    rt.progress = [];
    rt.error = null;
    if (!hasResources) rt.stage = "draft";
    else if (removing || !applied) {
      rt.stage = "failed";
      rt.error = (removing ? removalInterrupted : interrupted)(rt.record);
    } else if (ready) {
      rt.stage = "ready";
      if (rt.setupUrl) rt.finishing ??= finishingFor(rt, "done");
    } else return startFollow(rt);
    emit(rt);
  }

  /** The record itself has nothing wrong with it, so a "failed" stage only reports the last attempt. */
  const isSound = ({ record }: Entry): boolean => !record.hasResources || (record.applied && record.ready && !record.removing);

  function notRemoving({ record }: Entry): void {
    if (record.removing) throw refuse("This deployment is being deleted.", removalInterrupted(record).hint);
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
      try {
        const { credentials, oidcClientSecret } = await store.secrets(rt.record.id);
        if (oidcClientSecret) secrets.push(oidcClientSecret);
        secrets.push((await store.keyPair(rt.record.id)).privateKey);
        if (credentials) secrets.push(...adapterOf(rt).secretsOf(credentials));
      } catch {
        // Redact with what we have.
      }
    }
    const redact = createRedactor(secrets);
    if (!(error instanceof DeployError)) {
      return {
        title: "Something unexpected went wrong.",
        hint: "Try again. If it keeps happening, restart the app.",
        ...(error instanceof Error && error.message ? { detail: redact(error.message).slice(0, 2000) } : {}),
      };
    }
    const { title, hint, detail } = error.user;
    return { title: redact(title), hint: redact(hint), ...(detail ? { detail: redact(detail) } : {}) };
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
    return reason ? new DeployError({ ...error.user, hint: `${error.user.hint} ${reason} Choose "${ALLOW}", then try again.` }) : error;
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
    ...(error instanceof InvalidSettings ? { fields: error.fields } : {}),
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
    domain: rt.record.settings.domain, publicIp: rt.record.outputs?.publicIp ?? "", exactAddress: isCloud(rt),
  });

  function finishingFor(rt: Entry, state: "pending" | "done"): Finishing {
    return {
      publicIp: rt.record.outputs?.publicIp ?? "",
      dns: { automatic: rt.record.settings.dnsZone !== "", state: state === "done" ? "resolved" : "waiting", found: [] },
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
        const redact = createRedactor([(await store.keyPair(rt.record.id)).privateKey]);
        await finisher.follow({
          ...siteOf(rt),
          ssh: await sshTarget(rt),
          bootLogCommand: adapterOf(rt).bootLogCommand,
          rerunInstall: rt.record.installFailed,
          signal: abort.signal,
          onUpdate(u) {
            if (!current()) return;
            if (u.installState === "failed" || u.installState === "done") noteInstall(u.installState === "failed");
            rt.finishing = {
              publicIp: u.publicIp,
              dns: { automatic: rt.record.settings.dnsZone !== "", state: u.dnsState, found: u.dnsFound },
              install: { state: u.installState, lines: u.installLines.map(redact) },
              site: { state: u.siteState },
              setupLinkReady: takeSetupUrl(rt, u.setupUrl),
            };
            emit(rt);
          },
        });
        if (!current()) return;
        await save(rt, { ready: true, installFailed: false });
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

  // --- Terraform -------------------------------------------------------------

  /** What a plan or destroy runs with, for the recorded account only. `prepare`: also make the provider ready for a plan. */
  async function buildRun(rt: Entry, record: DeploymentRecord, clientSecret: string | undefined, prepare: boolean, signal?: AbortSignal): Promise<TerraformRun> {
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
      env: { ...adapter.env(credentials), TF_VAR_extra_env: JSON.stringify(deps.extraEnv(record.settings, clientSecret)) },
      redact: [...adapter.secretsOf(credentials), ...(clientSecret ? [clientSecret] : []), keyPair.privateKey],
      ...(signal ? { signal } : {}),
    };
  }

  const clientSecretOf = async (rt: Entry): Promise<string | undefined> => (await store.secrets(rt.record.id)).oidcClientSecret;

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
    if (settings.signIn.kind !== "oidc" || rt.secretKnown || rt.pending?.secretKnown || rt.pending?.clientSecret || (await clientSecretOf(rt))) return;
    rt.secretAsked = true;
    const message = "Enter the client secret again.";
    throw new InvalidSettings({
      title: "The client secret for your sign-in provider is not on this computer any more.",
      hint: "Go to the sign-in settings, enter it again and save. If your provider gave you none, save with the field empty.",
    }, { clientSecret: message });
  }

  async function checkPlan(rt: Entry): Promise<void> {
    notRemoving(rt);
    notTaken(rt, rt.record.server);
    await needCredentials(rt);
    const settings = rt.pending?.settings ?? rt.record.settings;
    const fields = deps.validateSettings(rt.record.target, settings);
    if (Object.keys(fields).length > 0) {
      throw new InvalidSettings({ title: "Some settings still need your attention.", hint: "Go back to the settings and correct them." }, fields);
    }
    await needClientSecret(rt, settings);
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

  async function planJob(rt: Entry, signal: AbortSignal, before?: () => Promise<void>): Promise<void> {
    await stopFollow(rt);
    const steps: [string, string][] = [
      ["tools", "Getting the deployment tool ready"],
      ["check", isCloud(rt) ? "Checking your account" : "Checking the settings"],
      ["plan", "Working out what will change"],
    ];
    Object.assign(rt, { stage: "planning", error: null, review: null, planned: null, finishing: null });
    setSteps(rt, steps, "tools");
    await before?.();
    await ensureTools((note) => setSteps(rt, steps, "tools", note));

    setSteps(rt, steps, "check");
    const settings = rt.pending?.settings ?? rt.record.settings;
    const releaseCommit = rt.pending?.releaseCommit ?? rt.record.releaseCommit;
    // SSH is needed until the first deployment has finished; afterwards it stays as the user left it.
    const wantsSsh = isCloud(rt) && (!rt.record.outputs || rt.record.sshCidr !== "");
    const sshCidr = wantsSsh ? `${await finisher.publicIpv4()}/32` : rt.record.sshCidr;
    const candidate = { settings, releaseCommit, sshCidr };
    const tfRun = await buildRun(rt, { ...rt.record, ...candidate }, rt.pending?.clientSecret ?? (await clientSecretOf(rt)), true, signal);

    setSteps(rt, steps, "plan");
    const changes = await terraform.plan(tfRun, () => undefined);
    if (changes.length === 0 && rt.record.hasResources) return adopt(rt, tfRun, candidate);

    const monthlyUsd = await monthlyPrice(rt, settings);
    rt.planned = { run: tfRun, changes, ...candidate };
    rt.review = toReview(changes, labeller(rt.record, adapterOf(rt)), monthlyUsd, adapterOf(rt).pricingUrl);
    rt.progress = [];
    rt.stage = "review";
  }

  async function commitPending(rt: Entry, patch: Partial<DeploymentRecord>): Promise<void> {
    if (rt.pending?.clientSecret !== undefined) {
      await store.setClientSecret(rt.record.id, rt.pending.clientSecret);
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
  async function adopt(rt: Entry, tfRun: TerraformRun, candidate: Partial<DeploymentRecord>): Promise<void> {
    await commitPending(rt, candidate);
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
    const { run: planRun, changes, settings, releaseCommit, sshCidr } = rt.planned!;
    const newMachine = changes.some((c) => isMachine(c) && (c.action === "create" || c.action === "replace"));
    rt.planned = null;
    rt.review = null;
    rt.stage = "applying";
    rt.setupUrl = null;
    rt.givenUp = false;
    emit(rt);
    await commitPending(rt, {
      settings, releaseCommit, sshCidr, hasResources: true, applied: false, ready: false, ...attempting(rt.record, settings),
      ...(newMachine ? { hostKey: null, installFailed: false } : {}),
    });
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
      settle(rt);
    } else if (rt.stage === "failed" && isSound(rt)) settle(rt);
    else emit(rt);
  }

  async function connectCloud(rt: Entry, credentials: Exclude<Credentials, { target: "server" }>, remember: boolean, submitted: string[]): Promise<ConnectOutcome> {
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
    const { accountId, accountLabel } = await adapterOf(rt).verify(accepted);
    const recorded = rt.record;
    if (recorded.hasResources && !isRecordedAccount(recorded, { accountId, accountLabel })) {
      throw refuse(
        "This is a different account.",
        `The deployment lives in "${recorded.accountLabel}", but these details are for "${accountLabel}". Connect with the original account.`,
      );
    }
    await store.setCredentials(rt.record.id, accepted, remember);
    if (recorded.accountId !== accountId || recorded.accountLabel !== accountLabel) await save(rt, { accountId, accountLabel });
    if (credentials.target === "gcp") deps.picker.release(credentials.keyFileRef);
    rt.options = null;
    return { kind: "connected", accountLabel };
  }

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
        if (!record.hasResources && record.releaseCommit !== deps.releaseCommit) {
          // Nothing runs the older release yet, so a draft simply follows the app.
          await store.refreshTemplates(record.id);
          record = { ...record, releaseCommit: deps.releaseCommit };
          await store.save(record);
          rt.record = record;
        }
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
    await store.remove(id);
    entries.delete(id);
    deps.onRemoved(id);
  }

  return {
    async appInfo() {
      return { version: deps.version, platform: deps.platform, releaseCommit: deps.releaseCommit, canRemember: deps.canRemember() };
    },

    async list() {
      await loaded;
      return [...entries.values()].map((rt) => toView(rt, deps.releaseCommit));
    },

    async create(target) {
      try {
        await loaded;
        const taken = new Set([...entries.values()].filter((e) => e.record.target === target).map((e) => toView(e, "").settings.name));
        let name = "draftmesh";
        for (let n = 2; taken.has(name); n += 1) name = `draftmesh-${n}`;
        const record: DeploymentRecord = {
          version: 1,
          id: randomUUID(),
          target,
          createdAt: deps.now().toISOString(),
          settings: {
            domain: "", name, region: "", zone: "", size: "", diskGb: 20, dnsZone: "",
            signIn: { kind: "builtin" }, image: { kind: "release" },
          },
          accountLabel: null,
          accountId: null,
          releaseCommit: deps.releaseCommit,
          hasResources: false,
          applied: false,
          everApplied: false,
          deployedDns: null,
          attemptedDns: null,
          removing: false,
          installFailed: false,
          ready: false,
          sshCidr: "",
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
        return { ok: true, value: toView(rt, deps.releaseCommit) };
      } catch (error) {
        return failed(null, error);
      }
    },

    pickFile: (purpose) => deps.picker.pick(purpose),
    awsProfiles: () => deps.awsProfiles(),

    connect: (id, credentials, remember) => run(id, async (rt, submitted) => {
      if (credentials.target !== rt.record.target) throw refuse("These details are for another kind of deployment.", "Go back and connect again.");
      const outcome = credentials.target === "server"
        ? await connectServer(rt, credentials, submitted)
        : await connectCloud(rt, credentials, remember, submitted);
      if (outcome.kind === "connected") {
        await refreshSecretKinds(rt);
        await afterEdit(rt);
      }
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
      const { clientSecret, ...settings } = input;
      if (clientSecret) submitted.push(clientSecret);
      const fields = { ...deps.validateSettings(rt.record.target, input), ...fixedSettings(rt, settings) };
      if (Object.keys(fields).length > 0) {
        throw new InvalidSettings({ title: "Some settings need your attention.", hint: "Correct the marked fields, then save again." }, fields);
      }
      const secretKnown = clientSecret !== undefined || rt.secretAsked || !rt.record.hasResources ||
        rt.record.settings.signIn.kind !== "oidc";
      if (rt.record.hasResources) {
        const secret = clientSecret ?? rt.pending?.clientSecret;
        rt.pending = {
          ...rt.pending, settings, ...(secretKnown ? { secretKnown } : {}), ...(secret === undefined ? {} : { clientSecret: secret }),
        };
      } else {
        rt.secretKnown = true;
        await save(rt, { settings });
        if (clientSecret !== undefined) await store.setClientSecret(id, clientSecret);
        await refreshSecretKinds(rt);
      }
      await afterEdit(rt);
      return toView(rt, deps.releaseCommit);
    }),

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
      notRemoving(rt);
      if (!isCloud(rt)) throw refuse("This server's firewall is yours to manage.", "The app does not change it.");
      if (!rt.record.applied || !["ready", "finishing", "failed"].includes(rt.stage)) {
        throw refuse("Remote access cannot be changed right now.", rt.stage === "review" ? "Carry out or leave the reviewed changes first." : "Finish the deployment first.");
      }
      if (!open && !rt.record.ready) throw refuse("Remote access is still needed to finish setting up the server.", "Turn it off once the site is up.");
      await needCredentials(rt);
      await needClientSecret(rt, rt.record.settings);

      const wasFollowing = rt.follow !== null;
      await stopFollow(rt);
      const before = { stage: rt.stage, error: rt.error, progress: rt.progress };
      const steps: [string, string][] = [["check", "Checking the firewall"], ["firewall", open ? "Allowing remote access from this computer" : "Turning off remote access"]];
      const abort = new AbortController();
      rt.abort = abort;
      let done = false;
      try {
        rt.stage = "applying";
        rt.error = null;
        setSteps(rt, steps, "check");
        await ensureTools(() => undefined);
        const sshCidr = open ? `${await finisher.publicIpv4()}/32` : "";
        const tfRun = await buildRun(rt, { ...rt.record, sshCidr }, await clientSecretOf(rt), false, abort.signal);
        const changes = await terraform.plan(tfRun, () => undefined);
        if (!changes.every(isFirewallOnly)) {
          await terraform.discard(tfRun.folder);
          throw refuse(
            "This would change more than the firewall, so nothing was changed.",
            "The server has other changes waiting, such as an update. Review and deploy those first, then try again.",
          );
        }
        setSteps(rt, steps, "firewall");
        if (open) await save(rt, { sshCidr });
        if (changes.length > 0) await terraform.apply(tfRun, () => undefined);
        else await terraform.discard(tfRun.folder);
        if (!open) await save(rt, { sshCidr });
        done = true;
      } finally {
        rt.abort = null;
        Object.assign(rt, before);
        if (wasFollowing || (done && !rt.record.ready)) startFollow(rt);
        else emit(rt);
      }
      return null;
    }, true),

    upgrade: (id) => start(id, async (rt) => {
      notRemoving(rt);
      if (!canUpgrade(rt.record, deps.releaseCommit)) throw refuse("There is no newer release to install.", "This deployment already runs the release this app carries.");
      await checkPlan(rt);
    }, (rt, signal) => planJob(rt, signal, async () => {
      await store.refreshTemplates(id);
      rt.pending = { ...rt.pending, releaseCommit: deps.releaseCommit };
    })),

    destroy: (id, confirmDomain) => start(id, async (rt) => {
      if (!rt.record.hasResources) throw refuse("There is nothing to delete.", "Remove the deployment from the list instead.");
      if (confirmDomain !== toView(rt, "").settings.domain) throw refuse("The web address does not match.", "Type the deployment's web address exactly as shown.");
      await needCredentials(rt);
      await verifyAccount(rt);
    }, async (rt, signal) => {
      const before = { stage: rt.stage, error: rt.error, progress: rt.progress };
      await stopFollow(rt);
      await terraform.discard(store.folder(id));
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
          const tfRun = await buildRun(rt, rt.record, await clientSecretOf(rt), false, signal);
          await withResourceSteps(rt, [], (onEvent) => terraform.destroy(tfRun, onEvent, markRemoving));
        } else {
          setSteps(rt, [["stop", "Stopping DraftMesh on the server"]], "stop");
          await deps.onboarding.stopServer(await sshTarget(rt), (await store.keyPair(id)).publicKey, markRemoving);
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
        installFailed: false, outputs: null, ...(cloud ? { sshCidr: "", hostKey: null } : {}),
      });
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

    critical: () => [...entries.values()].some((rt) => rt.stage === "applying" || rt.stage === "removing"),

    async shutdown() {
      closing = true;
      await Promise.all([...entries.values()].map(async (rt) => {
        rt.abort?.abort();
        await Promise.all([stopFollow(rt), rt.job]);
      }));
    },

    async idle(id) {
      await loaded;
      for (let rt = entries.get(id); rt && (rt.job || rt.follow); rt = entries.get(id)) await (rt.job ?? rt.follow?.done);
    },
  };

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
