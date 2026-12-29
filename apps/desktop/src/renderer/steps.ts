// Which screen a deployment shows, and the small rules the forms share. No React here.
import { ANSWER_FIELD, type Question } from "../shared/contract";
import type {
  Choice, DeploymentSettings, DeploymentView, DnsZone, FieldErrors, ProductInfo, SettingsInput, TargetId, TargetOptions,
} from "../shared/contract";

export type ConfigStep = "where" | "connect" | "address" | "server" | "signin" | "review";
export type StepId = ConfigStep | "deploy" | "finish";

/** A setup step the user opened. `then`: where to go after it; undefined means the next step. */
export interface Visit {
  step: ConfigStep;
  then?: Visit | null;
}

export const STEP_LABELS: Record<StepId, string> = {
  where: "Where",
  connect: "Connect",
  address: "Address",
  server: "Server",
  signin: "Sign-in",
  review: "Review",
  deploy: "Deploy",
  finish: "Finish",
};

export const TARGETS: Record<TargetId, { name: string; line: string; suits: string; account: string }> = {
  digitalocean: {
    name: "DigitalOcean",
    line: "Rents you one small server at a fixed monthly price.",
    suits: "Best if you have no cloud account yet.",
    account: "DigitalOcean account",
  },
  aws: {
    name: "Amazon Web Services",
    line: "Runs one server in your AWS account. There is more to set up first.",
    suits: "Best if your organization already uses AWS.",
    account: "AWS account",
  },
  gcp: {
    name: "Google Cloud",
    line: "Runs one server in your Google Cloud project. There is more to set up first.",
    suits: "Best if your organization already uses Google Cloud.",
    account: "Google Cloud project",
  },
  server: {
    name: "A Linux server you have",
    line: "Uses a machine you already run. Nothing new to pay for.",
    suits: "Best if you have a server the internet can reach.",
    account: "server",
  },
};

/** What the texts call the thing a deployment runs, and what it keeps. */
export interface What {
  name: string;
  /** At the start of a sentence. */
  Name: string;
  holds: string;
  kept: string;
}
export const nameWhat = ({ name, data }: ProductInfo): What =>
  ({ name, Name: name.charAt(0).toUpperCase() + name.slice(1), holds: `${data}, accounts and address`, kept: data });
export const whatOf = ({ about }: Pick<DeploymentView, "about">): What => nameWhat(about);

/** Something is asked on the sign-in step besides how people sign in. */
export const hasSignInChoice = ({ signIn }: ProductInfo): boolean => [signIn.builtin, signIn.oidc !== null, signIn.workos].filter(Boolean).length > 1;
export const isAnswered = (view: DeploymentView, { id, type }: Question): boolean =>
  (type === "password" ? view.answered.includes(id) : Boolean(view.settings.answers[id]));

export function stepsFor(target: TargetId | null): StepId[] {
  const all: StepId[] = ["where", "connect", "address", "server", "signin", "review", "deploy", "finish"];
  return target === "server" ? all.filter((s) => s !== "server") : all;
}

/** The setup step after or before `step`. */
export function neighbour(target: TargetId, step: ConfigStep, by: 1 | -1): ConfigStep | null {
  const steps = stepsFor(target).filter((s): s is ConfigStep => s !== "deploy" && s !== "finish");
  return steps[steps.indexOf(step) + by] ?? null;
}

/** Where a draft picks up again. */
export function firstIncomplete(view: DeploymentView): ConfigStep {
  if (view.credentials === "missing") return "connect";
  if (view.settings.domain === "") return "address";
  if (view.target !== "server" && (view.settings.region === "" || view.settings.size === "")) return "server";
  return "review";
}

export type Screen = ConfigStep | "deploy" | "finish" | "failed" | "manage" | "removing";

/** Only its address records are left: nothing can be set up again, only tidied up. */
export const isDeleted = (view: DeploymentView): boolean => !view.hasResources && view.dnsLeft.length > 0;

/** The snapshot decides; a visit only counts while the app is not changing anything. */
export function screenFor(view: DeploymentView, visit: Visit | null): Screen {
  switch (view.stage) {
    case "planning": return "review";
    // The plan stays valid until a setting is saved, so looking at a step does not drop it.
    case "review": return visit?.step ?? "review";
    case "applying": return "deploy";
    case "finishing": return visit?.step ?? "finish";
    case "removing": return "removing";
    case "draft": return visit?.step ?? firstIncomplete(view);
    case "failed":
      if (isDeleted(view)) return "failed";
      // After a delete that stopped, only deleting goes on: no step may lead to a new plan.
      return view.removalFailed && visit?.step !== "connect" ? "failed" : visit?.step ?? "failed";
    case "ready": return visit?.step ?? "manage";
  }
}

/** The address that is deployed. `settings` can already hold one that is not. */
export const liveDomain = (view: DeploymentView): string => view.url.replace(/^https:\/\//, "") || view.settings.domain;

/** The firewall may keep everyone but Cloudflare out. */
export const isClosed = ({ webLimit }: DeploymentView): boolean => webLimit !== null && ["on", "unsure", "outdated", "bypassed", "opening"].includes(webLimit);

/** The numbered step the rail marks for a screen. */
export function railStep(view: DeploymentView, screen: Screen): StepId | null {
  switch (screen) {
    case "failed": return view.removalFailed || isDeleted(view) ? null : view.finishing ? "finish" : view.hasResources ? "deploy" : "review";
    case "manage":
    case "removing": return null;
    default: return screen;
  }
}

// --- Settings --------------------------------------------------------------

const FIELD_STEP: Record<string, ConfigStep> = {
  domain: "address", dnsZone: "address", dnsHost: "address",
  region: "server", zone: "server", size: "server", diskGb: "server", name: "server",
  signIn: "signin", issuer: "signin", clientId: "signin", oidcName: "signin", organizationId: "signin", authkitDomain: "signin", clientSecret: "signin", image: "signin",
  allowedNetworks: "signin",
};

export interface SortedErrors {
  /** The earliest step that owns an error. */
  step: ConfigStep | null;
  /** Messages for fields no screen shows. */
  unknown: string[];
}

export function sortErrors(target: TargetId, fields: FieldErrors): SortedErrors {
  const shown = stepsFor(target);
  const steps: ConfigStep[] = [];
  const unknown: string[] = [];
  for (const [field, message] of Object.entries(fields)) {
    const step = field.startsWith(ANSWER_FIELD) ? "signin" : FIELD_STEP[field];
    if (step && shown.includes(step)) steps.push(step);
    else unknown.push(message);
  }
  steps.sort((a, b) => shown.indexOf(a) - shown.indexOf(b));
  return { step: steps[0] ?? null, unknown };
}

export function isBefore(target: TargetId, a: ConfigStep, b: ConfigStep): boolean {
  const steps = stepsFor(target);
  return steps.indexOf(a) < steps.indexOf(b);
}

/** People paste whole addresses. */
export function cleanDomain(text: string): string {
  return text.trim().toLowerCase().replace(/^[a-z]+:\/\//, "").replace(/[/?#].*$/, "").replace(/\.$/, "");
}

/** The hosted zone a domain belongs to: the longest match. Zone values can be opaque ids. */
export function matchZone(domain: string, zones: Choice[]): Choice | null {
  let best: Choice | null = null;
  const nameOf = (z: Choice) => z.label.toLowerCase().replace(/\.$/, "");
  for (const zone of zones) {
    const name = nameOf(zone);
    if (domain !== name && !domain.endsWith(`.${name}`)) continue;
    if (!best || name.length > nameOf(best).length) best = zone;
  }
  return best;
}

/** Where the record for `domain` can go. More than one when an account has several zones of the same name, as Route 53 allows. */
export function hostZones(domain: string, zones: DnsZone[]): DnsZone[] {
  const id = matchZone(domain, zones.map((z) => ({ value: z.id, label: z.name })))?.value;
  const name = zones.find((z) => z.id === id)?.name;
  return zones.filter((z) => z.name === name);
}

/** Cloudflare's own certificates are for a zone and the names directly in front of it. */
export const hasProxyCertificate = (domain: string, zone: DnsZone): boolean =>
  domain.split(".").length <= zone.name.split(".").length + 1;

/** Building the product on the server needs `memoryGb`. Providers round, so 4 GB can read a little lower. */
export function usableSizes(sizes: Choice[], image: DeploymentSettings["image"], memoryGb: number): Choice[] {
  if (image.kind === "custom") return sizes;
  return sizes.filter((s) => s.memoryMb === undefined || s.memoryMb >= memoryGb * 1000);
}

/** Saved settings, then this session's unsaved edits, with blanks filled from the provider's defaults. */
export function mergeSettings(
  view: DeploymentView, edits: Partial<SettingsInput>, options: TargetOptions | null,
): SettingsInput {
  const merged: SettingsInput = { ...view.settings, ...edits };
  if (!options || view.target === "server") return merged;
  const { defaults } = options;
  const pick = (value: string, choices: Choice[], fallback: string) => {
    if (value !== "" && (view.hasResources || choices.length === 0 || choices.some((c) => c.value === value))) return value;
    return choices.some((c) => c.value === fallback) ? fallback : choices[0]?.value ?? fallback;
  };
  merged.region = pick(merged.region, options.regions, defaults.region);
  merged.zone = options.zones.length > 0 ? pick(merged.zone, options.zones, defaults.zone) : merged.zone;
  const sizes = usableSizes(options.sizes, merged.image, view.about.memoryGb);
  merged.size = sizes.some((s) => s.value === merged.size) || (view.hasResources && merged.size === view.settings.size && merged.size !== "")
    ? merged.size
    : pick("", sizes, defaults.size);
  return merged;
}

/** What is wrong with the numbers, before they go to the app: it takes nothing but real ones. */
export function numberErrors(target: TargetId, input: SettingsInput): FieldErrors {
  if (target === "server" || (Number.isInteger(input.diskGb) && input.diskGb >= 10 && input.diskGb <= 1000)) return {};
  return { diskGb: "Enter a whole number of GB from 10 to 1000." };
}

/** The saved client secret belongs to another provider or client than the one in the form. */
export function secretIsStale(view: DeploymentView, { signIn }: Pick<SettingsInput, "signIn">): boolean {
  if (!view.hasClientSecret || signIn.kind === "builtin") return false;
  const saved = view.settings.signIn;
  if (saved.kind !== signIn.kind || saved.clientId !== signIn.clientId.trim()) return true;
  return saved.kind === "oidc" && signIn.kind === "oidc" && saved.issuer !== signIn.issuer.trim();
}

/** An empty secret keeps the saved one, unless that one belongs to another provider or client. */
export function withClientSecret(view: DeploymentView, input: SettingsInput): SettingsInput {
  return !input.clientSecret && secretIsStale(view, input) ? { ...input, clientSecret: "" } : input;
}

export function usd(amount: number): string {
  return `$${Number.isInteger(amount) ? amount : amount.toFixed(2)}`;
}

export function sizeText(size: Choice): string {
  return size.detail ? `${size.label}, ${size.detail}` : size.label;
}
