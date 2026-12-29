// What the renderer is shown, computed from what main knows.
import { isDeepStrictEqual } from "node:util";
import type { DeploymentSettings, DeploymentView, DnsProviderId, Finishing, PlanReview, ProgressStep, Stage, TargetOptions, UserError, WebLimitState } from "../shared/contract";
import { infoOf, productOf, type Product } from "../products";
import type { DeploymentRecord, PlannedChange, Release, Source, TargetAdapter, TerraformRun } from "../shared/internal";
import { OTHER_LABEL } from "./progress";

const MACHINES: ReadonlySet<string> = new Set(["aws_instance", "google_compute_instance", "digitalocean_droplet"]);
const FIREWALLS: ReadonlySet<string> = new Set(["aws_security_group", "google_compute_firewall", "digitalocean_firewall"]);

export const isMachine = (c: PlannedChange): boolean => MACHINES.has(c.type);
export const isFirewallOnly = (c: PlannedChange): boolean => FIREWALLS.has(c.type) && c.action !== "replace";

/** Edits to a deployment that has resources. They reach the record only when their plan is applied. */
export interface Pending {
  settings?: DeploymentSettings;
  /** As SettingsInput: "" clears it. */
  clientSecret?: string;
  /** Another release to install. */
  release?: Release;
  /** With these edits, the user has said what the client secret is (Entry.secretKnown). */
  secretKnown?: boolean;
  /** New passwords for the product's questions. "" clears one. */
  answers?: Record<string, string>;
}

/** A reviewed plan and what it was made from. */
export interface Planned {
  run: TerraformRun;
  changes: PlannedChange[];
  settings: DeploymentSettings;
  release: Release;
  sshCidr: string;
  webLimit: string[];
  webSelf: string;
  dns: PlanReview["dns"];
  workos: PlanReview["workos"];
}

/** One deployment while the app runs. Holds secrets (setupUrl, pending, planned.run): only toView leaves main. */
export interface Runtime {
  record: DeploymentRecord;
  pending: Pending | null;
  planned: Planned | null;
  stage: Stage;
  progress: ProgressStep[];
  review: PlanReview | null;
  finishing: Finishing | null;
  error: UserError | null;
  problem: UserError | null;
  credentials: DeploymentView["credentials"];
  dnsConnected: DnsProviderId[];
  hasClientSecret: boolean;
  /** The ids of the questions with a saved password. */
  answered: string[];
  options: TargetOptions | null;
  setupUrl: string | null;
  /** The last delete, in this run of the app, failed in a way that allows giving the deployment up. */
  givenUp: boolean;
  /** The frozen configuration knows how to limit who reaches the site. */
  limitable: boolean;
  /** What this run of the app knows about the limit beyond the record. */
  web: Extract<WebLimitState, "changing" | "stuck" | "outdated" | "bypassed"> | null;
}

export const isBehindProxy = ({ dnsHost }: DeploymentSettings): boolean => dnsHost?.provider === "cloudflare" && dnsHost.proxied;
export const isLimited = ({ webLimit }: DeploymentRecord): boolean => webLimit.length > 0;
/** The user wants only Cloudflare to reach the site, and the app can see to it. */
export const wantsLimit = ({ target }: DeploymentRecord, settings: DeploymentSettings): boolean =>
  target !== "server" && isBehindProxy(settings) && settings.onlyCloudflare;

function webLimitState({ record, limitable, web, credentials }: Runtime): WebLimitState | null {
  if (record.target === "server" || !record.hasResources) return null;
  if (web === "changing") return web;
  const wanted = wantsLimit(record, record.settings);
  if (isLimited(record)) return !wanted ? "opening" : record.webCheck ? "unsure" : web ?? "on";
  if (!isBehindProxy(record.settings)) return null;
  if (!limitable) return "unavailable";
  if (!wanted) return "off";
  return web === "stuck" ? web : credentials === "missing" ? "connect" : "waiting";
}

/** What the next deployment installs. Nothing runs a draft's yet, so it follows the source. */
export function nextProduct({ record, pending }: Pick<Runtime, "record" | "pending">, newest: ReturnType<Source["latest"]>): Product {
  return productOf({ product: record.product, definition: pending?.release?.definition ?? (record.hasResources ? null : newest.definition) ?? record.definition });
}

/** Saving a form without changing anything is not an edit. */
function hasEdits({ record, pending, hasClientSecret }: Runtime): boolean {
  if (!pending) return false;
  return (pending.settings !== undefined && !isDeepStrictEqual(pending.settings, record.settings)) ||
    Object.keys(pending.answers ?? {}).length > 0 ||
    (pending.clientSecret !== undefined && (pending.clientSecret !== "" || hasClientSecret)) ||
    (pending.release !== undefined && pending.release.commit !== record.releaseCommit);
}

/** The server is deleted, but not the address records the app made for it. */
export const hasDnsLeft = (record: DeploymentRecord): boolean => !record.hasResources && record.dnsRecords.length > 0;

/** Names a running site had before, whose records could not be deleted. While it is being set up, that may still come. */
export const oldRecords = ({ hasResources, ready, dnsRecords, settings }: DeploymentRecord): DeploymentRecord["dnsRecords"] =>
  hasResources && ready ? dnsRecords.filter((own) => own.domain !== settings.domain) : [];

/** Whether discardPlan() has something to drop, and something sound to go back to. */
export function canDiscard(rt: Runtime): boolean {
  const { applied, hasResources, removing } = rt.record;
  if (removing || hasDnsLeft(rt.record)) return false;
  if (rt.stage === "review") return true;
  if (rt.stage === "ready" || rt.stage === "finishing") return hasEdits(rt);
  // Planning clears `finishing`, so a failure that still has it is one of the finishing steps.
  return rt.stage === "failed" && (applied || !hasResources) && (rt.finishing === null || hasEdits(rt));
}

/** Whether forget() may drop a deployment that has resources. */
export function canAbandon({ record, stage, givenUp }: Runtime): boolean {
  if (!record.hasResources || stage === "removing") return false;
  // The user's own server costs nothing here, and a delete the app was closed in has failed too.
  return givenUp || (record.target === "server" && record.removing);
}

/** `newest`: what a first deployment or an update would install. */
export function toView(rt: Runtime, newest: ReturnType<Source["latest"]>): DeploymentView {
  const { record, pending } = rt;
  const isDraft = !record.hasResources && newest.commit !== null;
  return structuredClone({
    id: record.id,
    product: record.product,
    about: infoOf(nextProduct(rt, newest)),
    target: record.target,
    stage: rt.stage,
    createdAt: record.createdAt,
    settings: pending?.settings ?? record.settings,
    hasClientSecret: pending?.clientSecret === undefined ? rt.hasClientSecret : pending.clientSecret !== "",
    answered: [...new Set([...rt.answered, ...Object.keys(pending?.answers ?? {})])].filter((id) => pending?.answers?.[id] !== ""),
    credentials: rt.credentials,
    accountLabel: record.accountLabel,
    dnsConnected: rt.dnsConnected,
    ownsDnsRecord: record.hasResources && record.dnsRecords.some((own) => own.written && own.domain === record.settings.domain),
    dnsLeft: (hasDnsLeft(record) ? record.dnsRecords : oldRecords(record)).map(({ provider, domain }) => ({ provider, domain })),
    hasResources: record.hasResources,
    url: record.settings.domain ? `https://${record.settings.domain}` : "",
    progress: rt.progress,
    review: rt.review,
    finishing: rt.finishing,
    error: rt.error,
    problem: rt.problem,
    removalFailed: rt.stage === "failed" && record.removing,
    canAbandon: canAbandon(rt),
    canDiscard: canDiscard(rt),
    diskFixed: record.target !== "server" && record.everApplied,
    sshOpen: record.target !== "server" && record.hasResources && record.sshCidr !== "",
    webLimit: webLimitState(rt),
    canLimitWeb: record.target !== "server" && (rt.limitable || pending?.release !== undefined),
    releaseCommit: isDraft ? newest.commit! : record.releaseCommit,
    repository: isDraft ? newest.repository : record.repository,
    upgradeAvailable: canUpgrade(record, newest.commit),
  });
}

/** The commit alone decides: it names the same files in whatever repository it is. */
export const canUpgrade = (record: DeploymentRecord, newest: string | null): boolean =>
  record.applied && record.settings.image.kind === "release" && newest !== null && record.releaseCommit !== newest;

export const labeller = (record: DeploymentRecord, adapter: TargetAdapter) => (type: string): string =>
  record.target === "server" && type === "terraform_data"
    ? `Install ${productOf(record).name} on ${record.server?.host ?? "your server"}`
    : adapter.resourceLabels[type] ?? OTHER_LABEL;

export function toReview(changes: PlannedChange[], labelOf: (type: string) => string, monthlyUsd: number | null, pricingUrl: string | null, dns: PlanReview["dns"], workos: PlanReview["workos"]): PlanReview {
  const count = (...actions: PlannedChange["action"][]) => {
    const totals = new Map<string, number>();
    for (const c of changes) if (actions.includes(c.action)) totals.set(labelOf(c.type), (totals.get(labelOf(c.type)) ?? 0) + 1);
    return [...totals].map(([label, n]) => ({ label, count: n }));
  };
  return {
    create: count("create"),
    change: count("update", "replace"),
    remove: count("delete"),
    replacesMachine: changes.some((c) => isMachine(c) && c.action === "replace"),
    monthlyUsd,
    pricingUrl: monthlyUsd === null ? pricingUrl : null,
    dns,
    workos,
  };
}
