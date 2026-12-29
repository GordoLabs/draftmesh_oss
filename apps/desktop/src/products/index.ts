// What the Deployer knows about the software it installs, read from a settings file. The files of DraftMesh and of the
// Deployer itself are beside this one. Any other product keeps its own in its repository, as deployer.json, where
// somebody else writes it: every value is checked here before it reaches a page, a script or a server.
// The format is described in docs/deployer-products.md.
import { answerField, type DeploymentSettings, type FieldErrors, type ListedProduct, type ProductInfo, type Question, type SettingsInput } from "../shared/contract";
import catalogFile from "./catalog.json";
import deployerFile from "./deployer.json";
import draftmeshFile from "./draftmesh.json";

export const MANIFEST = "deployer.json";

/** Offered to everyone without typing a repository. The rest is read from the repository when somebody chooses one. */
export const CATALOG: readonly ListedProduct[] = catalogFile;

type Env = Record<string, string>;

export interface Product {
  format: 1;
  id: string;
  /** In the middle of a sentence. */
  name: string;
  summary: string;
  /** What a server holds, such as "Your documents". */
  data: string;
  exampleDomain: string;
  /** Building and running it needs a server with this much. */
  memoryGb: number;
  /** A path that answers 200 while it works. */
  health: string;
  /** `service`: what Caddy passes requests to, and the name to look for among the running containers. */
  install: { service: string } & (
    /** DraftMesh's own compose file, which comes with the Terraform configuration. `stage`: of its Dockerfile; `image` names the result. */
    | { stage?: string; image?: string; compose?: undefined }
    /** A compose file in the product's repository. `prepare`: a script to run there first. `generate`: secrets the server makes up. */
    | { compose: string; port: number; prepare?: string; generate: string[] }
  );
  /** It prints a one-time link for the first owner. `started`: what it prints after that; `signIn`: where the link leads once there is an owner. */
  ownerLink?: { path: string; signIn: string; started: string };
  env: Env;
  signIn: {
    builtin: boolean;
    oidc?: { redirect: string; env: Env };
    workos?: { redirect: string; signOut: string; ai?: string; env: Env };
  };
  questions: Question[];
}

/** The file is not one this Deployer can use. The message says what to change in it. */
export class InvalidProduct extends Error {}

const PLACEHOLDERS = {
  env: ["repository", "branch", "networks", "domain"],
  oidc: ["issuer", "clientId", "clientSecret", "name"],
  workos: ["clientId", "clientSecret", "organizationId", "joinRole", "authkitDomain", "name"],
} as const;

const ID = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const SERVICE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const URL_PATH = /^\/[A-Za-z0-9/_.-]*(\?[A-Za-z0-9=&_.-]+)?$/;
/** Inside the repository: no "..", nothing hidden behind a leading dash. */
const FILE = /^(?!.*(^|\/)\.\.?(\/|$))[A-Za-z0-9_.][A-Za-z0-9_./-]*[A-Za-z0-9_-]$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;
/** What the installation sets itself, or Docker reads. */
const RESERVED_ENV = /^(DEPLOYER|DM|COMPOSE|DOCKER)_|^DRAFTMESH_(DOMAIN|IMAGE|DATA_DIR|BIND|PORT|PUBLIC_ORIGIN|TRUSTED_PROXY)$/;
const DOMAIN = /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;

type Reader<T> = (value: unknown, at: string) => T;
const wrong = (at: string, need: string): never => { throw new InvalidProduct(`"${at}" ${need}.`); };

const text = (max: number, pattern?: RegExp, need = "has a value that is not allowed"): Reader<string> => (v, at) => {
  if (typeof v !== "string" || v.trim() === "" || v.length > max || /[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/.test(v)) return wrong(at, `must be a text of 1 to ${max} characters on one line`);
  return pattern && !pattern.test(v) ? wrong(at, need) : v;
};
const whole = (min: number, max: number): Reader<number> => (v, at) =>
  typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : wrong(at, `must be a whole number from ${min} to ${max}`);
const flag: Reader<boolean> = (v, at) => (typeof v === "boolean" ? v : wrong(at, "must be true or false"));
const maybe = <T>(read: Reader<T>): Reader<T | undefined> => (v, at) => (v === undefined ? undefined : read(v, at));
const listOf = <T>(max: number, read: Reader<T>): Reader<T[]> => (v, at) => {
  if (v === undefined) return [];
  return Array.isArray(v) && v.length <= max ? v.map((item, i) => read(item, `${at}[${i}]`)) : wrong(at, `must be a list of at most ${max}`);
};

function fields(v: unknown, at: string): Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : wrong(at, "must be an object");
}

/** Exactly these fields: a misspelled one would otherwise be ignored without a word. */
function shape<T>(v: unknown, at: string, readers: { [K in keyof T]-?: Reader<T[K]> }): T {
  const given = fields(v, at || MANIFEST);
  const path = (key: string): string => (at ? `${at}.${key}` : key);
  for (const key of Object.keys(given)) if (!Object.hasOwn(readers, key)) wrong(path(key), "is not a field this Deployer knows. A newer Deployer may");
  const out: Record<string, unknown> = {};
  for (const [key, read] of Object.entries(readers) as [string, Reader<unknown>][]) {
    const value = read(Object.hasOwn(given, key) ? given[key] : undefined, path(key));
    if (value !== undefined) out[key] = value;
  }
  return out as T;
}

const envName: Reader<string> = (v, at) => {
  const name = text(100, ENV_NAME, "must be the name of an environment variable")(v, at);
  return RESERVED_ENV.test(name) ? wrong(at, `may not be ${name}: the Deployer sets it`) : name;
};
const urlPath = text(200, URL_PATH, "must be a path such as /healthz");
/** It goes into a pattern the server's log is searched with. */
const plainPath = text(200, /^\/[A-Za-z0-9/_-]*$/, "must be a path of letters, digits, dashes and slashes");

const envOf = (allowed: readonly string[]): Reader<Env> => (v, at) => {
  if (v === undefined) return {};
  return Object.fromEntries(Object.entries(fields(v, at)).map(([name, template]) => {
    envName(name, `${at}.${name}`);
    const value = text(500, /^[^'\\]*$/, "may not contain a single quote or a backslash")(template, `${at}.${name}`);
    for (const [, key] of value.matchAll(/\{([^}]*)\}/g)) if (!allowed.includes(key!)) wrong(`${at}.${name}`, `has {${key}}, but only {${allowed.join("}, {")}} can be used there`);
    return [name, value];
  }));
};

const question: Reader<Question> = (v, at) => shape<Question>(v, at, {
  id: text(40, /^[a-z][A-Za-z0-9]*$/, "must be letters and digits, starting with a small letter"),
  env: envName,
  label: text(80),
  hint: maybe(text(400)),
  type: (type, where) => (type === "text" || type === "email" || type === "password" ? type : wrong(where, "must be text, email or password")),
  minLength: maybe(whole(1, 100)),
  optional: maybe(flag),
});

const install: Reader<Product["install"]> = (v, at) => {
  const service = text(63, SERVICE, "must be the name of a service in the compose file");
  if (fields(v, at).compose === undefined) return shape<Extract<Product["install"], { compose?: undefined }>>(v, at, {
    service, stage: maybe(text(60, SERVICE)), image: maybe(text(200, /^[a-z0-9][a-z0-9._/:-]*$/)),
    compose: () => undefined,
  });
  const file = text(200, FILE, "must be a file in the repository, such as deploy/compose.yaml");
  return shape<Extract<Product["install"], { compose: string }>>(v, at, {
    service, compose: file, port: whole(1, 65535), prepare: maybe(file), generate: listOf(20, envName),
  });
};

/** Checks a settings file. Throws InvalidProduct. */
export function parseProduct(value: unknown): Product {
  const format = fields(value, MANIFEST).format;
  if (format !== 1) wrong("format", "must be 1. A newer Deployer may know other formats");
  const product = shape<Product>(value, "", {
    format: () => 1,
    id: text(30, ID, "must be small letters, digits and single dashes, starting with a letter"),
    name: text(40),
    summary: text(200),
    data: (v, at) => (v === undefined ? "Your data" : text(40)(v, at)),
    exampleDomain: (v, at) => (v === undefined ? "app.example.com" : text(100, DOMAIN, "must be a name such as app.example.com")(v, at)),
    memoryGb: (v, at) => (v === undefined ? 4 : whole(4, 64)(v, at)),
    health: urlPath,
    install,
    ownerLink: (v, at) => (v === undefined ? undefined : shape<NonNullable<Product["ownerLink"]>>(v, at, {
      path: plainPath, signIn: plainPath, started: text(80, /^[A-Za-z0-9 ]+$/, "must be letters, digits and spaces"),
    })),
    env: envOf(PLACEHOLDERS.env),
    signIn: (v, at) => (v === undefined ? { builtin: true } : shape<Product["signIn"]>(v, at, {
      builtin: flag,
      oidc: (o, where) => (o === undefined ? undefined : shape<NonNullable<Product["signIn"]["oidc"]>>(o, where, { redirect: urlPath, env: envOf(PLACEHOLDERS.oidc) })),
      workos: (w, where) => (w === undefined ? undefined : shape<NonNullable<Product["signIn"]["workos"]>>(w, where, {
        redirect: urlPath, signOut: urlPath, ai: maybe(urlPath), env: envOf(PLACEHOLDERS.workos),
      })),
    })),
    questions: listOf(20, question),
  });
  const { signIn, questions } = product;
  if (product.install.service === "caddy") wrong("install.service", "may not be caddy: that is the Deployer's own");
  if (!signIn.builtin && !signIn.oidc && !signIn.workos) wrong("signIn", "needs at least one way to sign in");
  const twice = (names: string[]): string | undefined => names.find((name, i) => names.indexOf(name) !== i);
  const id = twice(questions.map((q) => q.id));
  if (id) wrong("questions", `has two questions with the id ${id}`);
  const generated = product.install.compose === undefined ? [] : product.install.generate;
  const always = [...questions.map((q) => q.env), ...generated, ...Object.keys(product.env)];
  const name = [signIn.oidc, signIn.workos].map((way) => twice([...always, ...Object.keys(way?.env ?? {})])).find(Boolean);
  if (name) wrong(MANIFEST, `sets ${name} in two places`);
  return product;
}

export const DRAFTMESH = parseProduct(draftmeshFile);
export const DEPLOYER = parseProduct(deployerFile);
const BUILT_IN: ReadonlyMap<string, Product> = new Map([DRAFTMESH, DEPLOYER].map((p) => [p.id, p]));
export const isBuiltIn = (id: string): boolean => BUILT_IN.has(id);

/** The same, from the text of a file in somebody's repository. */
export function readManifest(json: string): Product {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new InvalidProduct("It is not valid JSON.");
  }
  const product = parseProduct(value);
  if (isBuiltIn(product.id)) wrong("id", `may not be ${product.id}, which is taken`);
  if (product.install.compose === undefined) wrong("install.compose", "is missing");
  return product;
}

/** What a deployment runs, as its record says: a product from elsewhere is kept with the release it came with. */
export function productOf({ product, definition }: { product: string; definition: Product | null }): Product {
  const found = BUILT_IN.get(product) ?? definition;
  if (!found) throw new Error(`Unknown product ${product}`);
  return found;
}

/** A name at the start of a sentence. */
export const sentence = (name: string): string => name.charAt(0).toUpperCase() + name.slice(1);

/** Where it lives on a server. Folders of their own, so that no id can name one of the system's. */
export const foldersOf = ({ id, install: { compose } }: Product): { install: string; data: string } =>
  compose === undefined ? { install: "/opt/draftmesh", data: "/var/lib/draftmesh" } : { install: `/opt/deployer/${id}`, data: `/var/lib/deployer/${id}` };

const opensFrom = ({ env }: Product): boolean => Object.values(env).some((template) => template.includes("{networks}"));

/** What the pages may know. */
export const infoOf = (product: Product): ProductInfo => ({
  id: product.id, name: product.name, summary: product.summary, data: product.data, exampleDomain: product.exampleDomain, memoryGb: product.memoryGb,
  ownerLink: product.ownerLink !== undefined, networks: opensFrom(product), customImage: product.install.compose === undefined, questions: product.questions,
  signIn: { builtin: product.signIn.builtin, oidc: product.signIn.oidc?.redirect ?? null, workos: product.signIn.workos !== undefined, workosAi: product.signIn.workos?.ai !== undefined },
  dataFolder: foldersOf(product).data,
});

/** A setting whose template names something that is empty is left out. */
function fill(env: Env, values: Record<string, string | undefined>): Env {
  return Object.fromEntries(Object.entries(env)
    .filter(([, template]) => [...template.matchAll(/\{(\w+)\}/g)].every(([, key]) => values[key!]))
    .map(([name, template]) => [name, template.replace(/\{(\w+)\}/g, (_all, key: string) => values[key]!)]));
}

/** The settings of the product's own on the server. Holds secrets. */
export function envFor(
  product: Product, { settings, repository, branch }: { settings: DeploymentSettings; repository: string; branch: string },
  clientSecret: string | undefined, secretAnswers: Record<string, string>,
): Env {
  const { signIn, allowedNetworks, domain } = settings;
  const answers = Object.fromEntries(product.questions.flatMap(({ id, env, type }) => {
    const answer = (type === "password" ? secretAnswers : settings.answers)[id];
    return answer ? [[env, answer]] : [];
  }));
  return {
    ...fill(product.env, { repository, branch, networks: allowedNetworks.join(","), domain }),
    ...answers,
    ...(signIn.kind === "oidc" ? fill(product.signIn.oidc?.env ?? {}, { ...signIn, name: signIn.name.trim(), clientSecret })
      : signIn.kind === "workos" ? fill(product.signIn.workos?.env ?? {}, { ...signIn, name: signIn.name.trim(), clientSecret, joinRole: signIn.organizationId && signIn.joinRole })
        : {}),
  };
}

/** What is wrong with the answers in the form. A password that is not in the form may be saved already: see missingAnswers. */
export function answerErrors(product: Product, { answers, secretAnswers = {} }: SettingsInput): FieldErrors {
  const errors: FieldErrors = {};
  for (const { id, type, minLength = 1, optional } of product.questions) {
    const secret = type === "password";
    const answer = (secret ? secretAnswers : answers)[id];
    if (secret && answer === undefined) continue;
    const at = answerField(id);
    if (!answer?.trim()) {
      if (!optional) errors[at] = "This needs an answer.";
    } else if (/['\r\n\u0000]/.test(answer) || answer.endsWith("\\")) errors[at] = "This may not contain a single quote (') or end with a backslash (\\).";
    else if (answer.length > 500) errors[at] = "Use at most 500 characters.";
    else if (answer.length < minLength) errors[at] = `Use at least ${minLength} characters.`;
    else if (type === "email" && !/^[^\s@"<>]+@([a-z0-9-]+\.)+[a-z]{2,}$/i.test(answer)) errors[at] = "Enter an email address, such as you@example.com.";
  }
  return errors;
}

/** Passwords the product needs, and nobody has entered or this computer no longer has. */
export const missingAnswers = (product: Product, known: Record<string, string>): string[] =>
  product.questions.filter((q) => q.type === "password" && !q.optional && !known[q.id]).map((q) => q.id);
