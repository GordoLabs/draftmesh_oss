// Phase 2 config (p2-interfaces §7): draftmesh.config.yml + DRAFTMESH_* env overrides → OssConfig.
// With no file and no env the server boots on 127.0.0.1:4400, provider none, one workspace on file:.
// (the folder's own real .md files); workspaces created at run time land in their own invisible slot,
// .draftmesh/workspaces/<id>/ (p3-interfaces §11).
//
// Security: the bind/provider/origin checks below keep provider `none` (no authentication) off any
// non-loopback interface, and keep every sign-in provider's (builtin, oidc, workos) session cookies off a plain-http
// public origin (builtin alone also accepts http on a loopback hostname, e.g. http://localhost:4400).

import { readFile } from "node:fs/promises";
import * as path from "node:path";
import { parseDocument } from "yaml";
import type { AuthProviderKind } from "@draftmesh/server/auth/provider";
import { ConfigError, type OssConfig } from "./types.js";
import { parseStoreUrl, StoreUrlError } from "./store-url.js";
import { parseAuthProviderConfig } from "./auth-config.js";
import { parseEmailConfig } from "./email-config.js";
import type { StoreUrl } from "./types.js";

const DEFAULT_BIND = "127.0.0.1";
const DEFAULT_PORT = 4400;
const DEFAULT_META_URL = "sqlite:./.draftmesh/meta.db";
const DEFAULT_STORE = "file:.";
const SLOT = ".draftmesh/workspaces/{id}";
const DEFAULT_MAX_DOCUMENT_BYTES = 5_000_000;
const DEFAULT_FILE = "draftmesh.config.yml";
const MAX_WORKSPACE_NAME = 120;

const TOP_KEYS = ["server", "auth", "email", "meta", "defaultStore", "workspaces", "maxDocumentBytes"];
const SERVER_KEYS = ["bind", "port", "publicOrigin", "webDist", "trustedProxy", "manageDatastores"];
const AUTH_KEYS = ["provider", "allowRegistration", "oidc", "workos"];
const META_KEYS = ["url"];
const WORKSPACE_KEYS = ["store"];

const PROVIDER_KINDS: readonly AuthProviderKind[] = ["none", "builtin", "oidc", "workos"];
const AVAILABLE_PROVIDERS: readonly AuthProviderKind[] = ["none", "builtin", "oidc", "workos"];

const LOOPBACK = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);

/** True for the hosts provider `none` may bind: 127.0.0.1, ::1, [::1], localhost. */
export function isLoopbackHost(host: string): boolean {
  return LOOPBACK.has(host.trim().toLowerCase());
}

/** The implicit workspace's name: the cwd's basename, else "workspace"; at most 120 chars. */
export function defaultWorkspaceName(cwd: string): string {
  const base = path.basename(path.resolve(cwd)).trim();
  const name = base === "" || base === "/" ? "workspace" : base;
  return Array.from(name).slice(0, MAX_WORKSPACE_NAME).join("").trim() || "workspace";
}

/** The env-var stem for a workspace name: upper-cased, every non-[A-Z0-9] run → "_". */
function envStem(name: string): string {
  return name.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
}

function envValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const v = env[key];
  return v === undefined || v === "" ? undefined : v;
}

type Mapping = Record<string, unknown>;

function isMapping(v: unknown): v is Mapping {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function mappingAt(v: unknown, key: string): Mapping {
  if (v === undefined || v === null) return {};
  if (!isMapping(v)) throw new ConfigError(`Config key "${key}" must be a mapping of keys to values; fix its value.`);
  return v;
}

function checkKeys(obj: Mapping, allowed: readonly string[], where: string): void {
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) {
      const name = where === "" ? k : `${where}.${k}`;
      throw new ConfigError(
        `Unknown config key "${name}"; remove it (allowed${where === "" ? "" : ` under ${where}`}: ${allowed.join(", ")}).`,
      );
    }
  }
}

function stringAt(v: unknown, label: string): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string" || v.trim() === "") {
    throw new ConfigError(`Config key ${label} must be a non-empty string; fix its value.`);
  }
  return v.trim();
}

function parsePort(v: unknown, label: string): number {
  let n: number | null = null;
  if (typeof v === "number" && Number.isInteger(v)) n = v;
  else if (typeof v === "string" && /^\d{1,5}$/.test(v.trim())) n = Number(v.trim());
  if (n === null || n < 0 || n > 65535) {
    throw new ConfigError(`${label} must be an integer from 0 to 65535 (got ${JSON.stringify(v)}); set a valid port.`);
  }
  return n;
}

function parseBooleanSetting(v: unknown, label: string): boolean {
  if (typeof v === "boolean") return v;
  if (typeof v === "string") {
    const t = v.trim().toLowerCase();
    if (t === "true" || t === "1" || t === "yes") return true;
    if (t === "false" || t === "0" || t === "no") return false;
  }
  throw new ConfigError(`${label} must be true or false (got ${JSON.stringify(v)}); set true or false.`);
}

function parseProvider(v: string, label: string): AuthProviderKind {
  const kind = v.trim().toLowerCase() as AuthProviderKind;
  if (!PROVIDER_KINDS.includes(kind)) {
    throw new ConfigError(`${label} "${v}" is not a known provider; use none, builtin, oidc or workos.`);
  }
  if (!AVAILABLE_PROVIDERS.includes(kind)) {
    throw new ConfigError(`auth.provider ${kind} is not available yet; use none, builtin, oidc or workos.`);
  }
  return kind;
}

function parsePublicOrigin(v: string, label: string): string {
  const raw = v.trim();
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ConfigError(`${label} "${raw}" is not a URL; give an origin such as https://docs.example.com.`);
  }
  const plainOrigin =
    (u.protocol === "http:" || u.protocol === "https:") &&
    u.username === "" &&
    u.password === "" &&
    u.pathname === "/" &&
    u.search === "" &&
    u.hash === "" &&
    !raw.includes("?") &&
    !raw.includes("#");
  if (!plainOrigin) {
    throw new ConfigError(
      `${label} "${raw}" must be a bare http(s) origin with no path, query or fragment; use e.g. https://docs.example.com.`,
    );
  }
  return u.origin;
}

/** True for an `http://` origin whose hostname is 127.0.0.1, localhost or [::1] (URL keeps IPv6 brackets). */
function isHttpLoopbackOrigin(origin: string): boolean {
  const u = new URL(origin);
  return u.protocol === "http:" && isLoopbackHost(u.hostname);
}

function parseStoreOrThrow(raw: string, baseDir: string, label: string): string {
  try {
    parseStoreUrl(raw, baseDir);
  } catch (err) {
    if (err instanceof StoreUrlError) throw new ConfigError(`${label}: ${err.message}`);
    throw err;
  }
  return raw.trim();
}

/**
 * True for a store that holds many workspaces at one URL (`temp:` / `temp:<label>`, `postgres*`): the
 * registry keys each workspace by its id there, so it needs no per-workspace slot.
 */
function isMultiWorkspaceStore(url: StoreUrl): boolean {
  return url.scheme === "postgres" || (url.scheme === "temp" && !url.path);
}

/**
 * The per-workspace slot under a single-location store: its path / prefix / dir + `/.draftmesh/workspaces/{id}`,
 * keeping any `#ref` and `?query` after it. The dot segment keeps the slot invisible to the parent's scan.
 */
function slotOf(store: string): string {
  const s = store.trim();
  // The path part ends at the first "?" or "#" (file: paths are taken whole: they carry neither).
  let end = s.length;
  if (!s.startsWith("file:")) {
    for (const ch of ["?", "#"]) {
      const i = s.indexOf(ch);
      if (i >= 0 && i < end) end = i;
    }
  }
  const head = s.slice(0, end);
  const sep = head.endsWith("/") ? "" : "/";
  return `${head}${sep}${SLOT}${s.slice(end)}`;
}

/**
 * §11: the store for created workspaces and config workspaces without a `store`. Also applied to a
 * named datastore's store (Settings → Storage) when a workspace is created on it.
 */
export function defaultStoreFor(store: string, baseDir: string): string {
  const url = parseStoreUrl(store, baseDir);
  if (isMultiWorkspaceStore(url) || store.includes("{id}")) return store;
  return slotOf(store);
}

/** The single location a store names, for the config overlap check (null: multi-workspace or templated). */
function configLocation(store: string, baseDir: string): { key: string; fsPath: string | null } | null {
  if (store.includes("{id}")) return null;
  const url = parseStoreUrl(store, baseDir);
  switch (url.scheme) {
    case "temp":
      return url.path ? { key: `fs:${url.path}`, fsPath: url.path } : null;
    case "file":
      return { key: `fs:${url.path}`, fsPath: url.path };
    case "s3":
      return { key: `s3://${url.bucket}/${url.prefix}`, fsPath: null };
    case "github":
      return { key: `github:${url.owner.toLowerCase()}/${url.repo.toLowerCase()}#${url.ref ?? ""}:${url.dir}`, fsPath: null };
    case "postgres":
      return null;
  }
}

/** True when `inner` sits strictly inside `outer` and no segment between them is a dot segment. */
function nestedVisibly(outer: string, inner: string): boolean {
  const rel = path.relative(outer, inner);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return false;
  return !rel.split(path.sep).some((seg) => seg.startsWith("."));
}

/** ConfigError when two config workspaces share one location, or one folder root sits inside another. */
function checkOverlaps(workspaces: ReadonlyArray<{ name: string; store: string }>, baseDir: string): void {
  const located = workspaces.map((ws) => ({ name: ws.name, loc: configLocation(ws.store, baseDir) }));
  for (let i = 0; i < located.length; i++) {
    const a = located[i]!;
    if (a.loc === null) continue;
    for (let j = i + 1; j < located.length; j++) {
      const b = located[j]!;
      if (b.loc === null) continue;
      if (a.loc.key === b.loc.key) {
        throw new ConfigError(
          `Workspaces "${a.name}" and "${b.name}" use the same store location; give each workspace its own folder, prefix or directory.`,
        );
      }
      if (a.loc.fsPath !== null && b.loc.fsPath !== null) {
        const [outer, inner] = nestedVisibly(a.loc.fsPath, b.loc.fsPath)
          ? [a, b]
          : nestedVisibly(b.loc.fsPath, a.loc.fsPath)
            ? [b, a]
            : [null, null];
        if (outer !== null && inner !== null) {
          throw new ConfigError(
            `Workspace "${inner.name}" is stored inside the folder of workspace "${outer.name}", so its documents would also appear there; move one of them to a folder outside the other.`,
          );
        }
      }
    }
  }
}

async function readConfigFile(file: string, explicit: boolean): Promise<string | null> {
  try {
    return await readFile(file, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" && !explicit) return null;
    if (code === "ENOENT") {
      throw new ConfigError(`Config file ${file} does not exist; create it or point DRAFTMESH_CONFIG at an existing file.`);
    }
    throw new ConfigError(`Config file ${file} could not be read (${code ?? String(err)}); check that it is a readable file.`);
  }
}

export async function loadOssConfig(opts: { cwd: string; env: NodeJS.ProcessEnv; configPath?: string }): Promise<OssConfig> {
  const cwd = path.resolve(opts.cwd);
  const env = opts.env;

  const named = opts.configPath !== undefined && opts.configPath !== "" ? opts.configPath : envValue(env, "DRAFTMESH_CONFIG");
  const file = named !== undefined ? path.resolve(cwd, named) : path.join(cwd, DEFAULT_FILE);
  const text = await readConfigFile(file, named !== undefined);

  let top: Mapping = {};
  let configPath: string | null = null;
  if (text !== null) {
    configPath = file;
    const doc = parseDocument(text);
    if (doc.errors.length > 0) {
      const e = doc.errors[0]!;
      const line = e.linePos?.[0]?.line;
      const firstLine = e.message.split("\n")[0];
      throw new ConfigError(`Config file ${file} is not valid YAML${line ? ` at line ${line}` : ""} (${firstLine}); fix the syntax.`);
    }
    const js: unknown = doc.toJS();
    if (js !== null && js !== undefined && !isMapping(js)) {
      throw new ConfigError(`Config file ${file} must hold a mapping of keys (server, auth, meta, …) at the top level; fix its shape.`);
    }
    top = isMapping(js) ? js : {};
  }
  const baseDir = configPath !== null ? path.dirname(configPath) : cwd;

  checkKeys(top, TOP_KEYS, "");
  const server = mappingAt(top.server, "server");
  checkKeys(server, SERVER_KEYS, "server");
  const auth = mappingAt(top.auth, "auth");
  checkKeys(auth, AUTH_KEYS, "auth");
  const meta = mappingAt(top.meta, "meta");
  checkKeys(meta, META_KEYS, "meta");

  // server.bind
  const bindEnv = envValue(env, "DRAFTMESH_BIND");
  const bind = bindEnv !== undefined ? stringAt(bindEnv, "DRAFTMESH_BIND")! : (stringAt(server.bind, "server.bind") ?? DEFAULT_BIND);
  if (/\s/.test(bind)) throw new ConfigError(`server.bind "${bind}" contains whitespace; give a single host or address.`);

  // server.port
  const portEnv = envValue(env, "DRAFTMESH_PORT");
  const port =
    portEnv !== undefined
      ? parsePort(portEnv, "DRAFTMESH_PORT (server.port)")
      : server.port === undefined || server.port === null
        ? DEFAULT_PORT
        : parsePort(server.port, "server.port");

  // server.publicOrigin
  const originEnv = envValue(env, "DRAFTMESH_PUBLIC_ORIGIN");
  const originRaw = originEnv ?? stringAt(server.publicOrigin, "server.publicOrigin");
  const publicOrigin =
    originRaw === undefined
      ? null
      : parsePublicOrigin(originRaw, originEnv !== undefined ? "DRAFTMESH_PUBLIC_ORIGIN (server.publicOrigin)" : "server.publicOrigin");

  // server.webDist
  const webDistRaw = stringAt(server.webDist, "server.webDist");
  const webDist = webDistRaw === undefined ? null : path.resolve(baseDir, webDistRaw);

  // server.trustedProxy: key the sign-in rate limits on X-Forwarded-For (only behind a proxy that sets it).
  const trustedProxyEnv = envValue(env, "DRAFTMESH_TRUSTED_PROXY");
  const trustedProxy =
    trustedProxyEnv !== undefined
      ? parseBooleanSetting(trustedProxyEnv, "DRAFTMESH_TRUSTED_PROXY (server.trustedProxy)")
      : server.trustedProxy === undefined || server.trustedProxy === null
        ? false
        : parseBooleanSetting(server.trustedProxy, "server.trustedProxy");

  // server.manageDatastores: may an owner add and remove named datastores in Settings → Storage.
  const manageDatastoresEnv = envValue(env, "DRAFTMESH_MANAGE_DATASTORES");
  const manageDatastores =
    manageDatastoresEnv !== undefined
      ? parseBooleanSetting(manageDatastoresEnv, "DRAFTMESH_MANAGE_DATASTORES (server.manageDatastores)")
      : server.manageDatastores === undefined || server.manageDatastores === null
        ? true
        : parseBooleanSetting(server.manageDatastores, "server.manageDatastores");

  // auth.provider
  const providerEnv = envValue(env, "DRAFTMESH_AUTH_PROVIDER");
  const providerRaw = providerEnv ?? stringAt(auth.provider, "auth.provider");
  // With no provider named, the bind decides (p7 E1): loopback → none, anything else → builtin, so a
  // plain `docker run -p 4400:4400` boots with sign-in. An explicit value (even `none`) always wins.
  const provider =
    providerRaw === undefined
      ? isLoopbackHost(bind)
        ? "none"
        : "builtin"
      : parseProvider(providerRaw, providerEnv !== undefined ? "DRAFTMESH_AUTH_PROVIDER (auth.provider)" : "auth.provider");
  // auth.allowRegistration: may people ask to join; an owner approves each request.
  const allowRegistrationEnv = envValue(env, "DRAFTMESH_ALLOW_REGISTRATION");
  const allowRegistration =
    allowRegistrationEnv !== undefined
      ? parseBooleanSetting(allowRegistrationEnv, "DRAFTMESH_ALLOW_REGISTRATION (auth.allowRegistration)")
      : auth.allowRegistration === undefined || auth.allowRegistration === null
        ? false
        : parseBooleanSetting(auth.allowRegistration, "auth.allowRegistration");
  if (allowRegistration && provider === "none") {
    throw new ConfigError(
      "auth.allowRegistration needs sign-in, and auth.provider is none; set auth.provider to builtin, oidc or workos, or turn auth.allowRegistration off.",
    );
  }
  // auth.oidc / auth.workos (p6 §15): both blocks key-checked; only the active provider's is parsed and returned.
  const providerConfig = parseAuthProviderConfig(auth, env, provider);

  // email: how to send mail; absent when nothing is set.
  const email = parseEmailConfig(mappingAt(top.email, "email"), env);

  // meta.url (relative sqlite paths stay as written; the MetaStore opener resolves against baseDir)
  const metaUrl = envValue(env, "DRAFTMESH_META_URL") ?? stringAt(meta.url, "meta.url") ?? DEFAULT_META_URL;

  // maxDocumentBytes
  let maxDocumentBytes = DEFAULT_MAX_DOCUMENT_BYTES;
  if (top.maxDocumentBytes !== undefined && top.maxDocumentBytes !== null) {
    const m = top.maxDocumentBytes;
    if (typeof m !== "number" || !Number.isSafeInteger(m) || m <= 0) {
      throw new ConfigError(`maxDocumentBytes must be a positive integer number of bytes (got ${JSON.stringify(m)}); fix its value.`);
    }
    maxDocumentBytes = m;
  }

  // defaultStore (§11): S = DRAFTMESH_STORE ?? file defaultStore ?? "file:." is the implicit workspace's
  // store; created workspaces (and config workspaces without a store) get S itself when it holds many
  // workspaces or is templated, otherwise their own slot under it.
  const storeEnv = envValue(env, "DRAFTMESH_STORE");
  const implicitStore =
    storeEnv !== undefined
      ? parseStoreOrThrow(storeEnv, baseDir, "DRAFTMESH_STORE (defaultStore)")
      : parseStoreOrThrow(stringAt(top.defaultStore, "defaultStore") ?? DEFAULT_STORE, baseDir, "defaultStore");
  const defaultStore = defaultStoreFor(implicitStore, baseDir);

  // workspaces
  const declared: Array<{ name: string; store: string | undefined; label: string }> = [];
  if (top.workspaces === undefined || top.workspaces === null) {
    declared.push({ name: defaultWorkspaceName(cwd), store: implicitStore, label: "the default workspace" });
  } else {
    if (!isMapping(top.workspaces)) {
      throw new ConfigError(`Config key "workspaces" must be a mapping of workspace name to { store }; fix its value.`);
    }
    for (const [rawName, entry] of Object.entries(top.workspaces)) {
      const name = rawName.trim();
      if (name.length === 0 || Array.from(name).length > MAX_WORKSPACE_NAME) {
        throw new ConfigError(`Workspace name "${rawName}" must be 1 to ${MAX_WORKSPACE_NAME} characters; rename it.`);
      }
      const body = mappingAt(entry, `workspaces.${rawName}`);
      checkKeys(body, WORKSPACE_KEYS, `workspaces.${rawName}`);
      declared.push({ name, store: stringAt(body.store, `workspaces.${rawName}.store`), label: `workspaces.${rawName}.store` });
    }
  }

  const seen = new Map<string, string>();
  const workspaces: Array<{ name: string; store: string }> = [];
  for (const ws of declared) {
    const key = ws.name.toLowerCase();
    const prior = seen.get(key);
    if (prior !== undefined) {
      throw new ConfigError(`Workspace names "${prior}" and "${ws.name}" differ only by case; give each workspace a distinct name.`);
    }
    seen.set(key, ws.name);
    const overrideKey = `DRAFTMESH_WORKSPACE_${envStem(ws.name)}_STORE`;
    const override = envValue(env, overrideKey);
    const store =
      override !== undefined
        ? parseStoreOrThrow(override, baseDir, overrideKey)
        : ws.store !== undefined
          ? parseStoreOrThrow(ws.store, baseDir, ws.label)
          : defaultStore;
    workspaces.push({ name: ws.name, store });
  }
  checkOverlaps(workspaces, baseDir);

  // Exposure guards.
  if (!isLoopbackHost(bind)) {
    if (provider === "none") {
      throw new ConfigError(
        `server.bind ${bind} is not a loopback address and auth.provider none has no sign-in; bind to 127.0.0.1, or use auth.provider builtin with an https publicOrigin.`,
      );
    }
    // builtin also accepts a plain-http origin whose hostname is loopback (the container's
    // http://localhost:4400). Safe because: the front's Host allowlist answers 421 to any Host other than
    // loopback or the publicOrigin host (blocks DNS rebinding and LAN-address browsing); builtin still
    // requires sign-in and the first owner is claimed only via the setup link printed to the terminal;
    // the cookie table (p2 §4.1) issues a non-Secure dm_session only for http loopback origins.
    // Residual: a LAN client forging `Host: localhost:4400` reaches the sign-in page over plain http.
    if (provider === "builtin") {
      if (publicOrigin === null || !(publicOrigin.startsWith("https://") || isHttpLoopbackOrigin(publicOrigin))) {
        throw new ConfigError(
          `server.bind ${bind} is not a loopback address, so auth.provider builtin needs a publicOrigin that is https (such as https://docs.example.com) or http on this computer (such as http://localhost:4400); set DRAFTMESH_PUBLIC_ORIGIN.`,
        );
      }
    } else if (publicOrigin === null || !publicOrigin.startsWith("https://")) {
      throw new ConfigError(
        `server.bind ${bind} is not a loopback address, so auth.provider ${provider} needs an https server.publicOrigin; set one such as https://docs.example.com.`,
      );
    }
  }

  return {
    server: { bind, port, publicOrigin, webDist, trustedProxy, manageDatastores },
    auth: { provider, allowRegistration, ...providerConfig },
    ...(email !== undefined ? { email } : {}),
    meta: { url: metaUrl },
    baseDir,
    defaultStore,
    workspaces,
    maxDocumentBytes,
    configPath,
  };
}
