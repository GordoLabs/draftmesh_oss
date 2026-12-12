// Store URLs (p2-interfaces §6, p3-interfaces §9): parse a workspace's `store` string and resolve it to a
// VersionBackend. `temp:` / `temp:<label>` are served by one shared in-memory store; every other scheme is
// opened by dynamically importing its adapter package (@draftmesh/store-fs, -s3, -github, -postgres).

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { VersionBackend } from "@draftmesh/engine/version/backend";
import type {
  ExternalCommitNotice,
  FsAdapterModule,
  GitHubAdapterModule,
  OpenedStore,
  PostgresAdapterModule,
  S3AdapterModule,
  S3Location,
  StoreOpenContext,
  StoreOpenFailure,
} from "@draftmesh/store-kit/adapter";
import { OptionalModuleMissingError } from "@draftmesh/platform/optional-module";
import { createMemoryVersionStore, type MemoryVersionStore } from "@draftmesh/store-memory/memory-version-backend";
import type { StoreRegistry, StoreScheme, StoreUrl, WorkspaceStorageFact } from "./types.js";

const ACCEPTED_FORMS =
  "temp:, temp:<label>, temp:/<path>, file:<path>, file:///<absolute path>, " +
  "s3://<bucket>[/<prefix>][?endpoint=&region=&forcePathStyle=&mirror=], " +
  "github:<owner>/<repo>[/<dir>][#<ref>][?apiUrl=&tokenEnv=], postgres://… or postgresql://… " +
  "[?encryption=none|local|kms&kmsKeyArn=], postgres: (connection string from DRAFTMESH_POSTGRES_URL)";

export class StoreUrlError extends Error {
  readonly code = "store_url_invalid";
  constructor(message: string) {
    super(message);
    this.name = "StoreUrlError";
  }
}

export class StoreUnavailableError extends Error {
  readonly code = "store_unavailable";
  /** Why the store is unavailable, when known (mirrors store-kit's StoreOpenFailure). */
  readonly reason: StoreOpenFailure | null;
  constructor(
    readonly scheme: StoreScheme,
    readonly workspaceName: string | null,
    detail?: string,
    opts?: { reason?: StoreOpenFailure; message?: string },
  ) {
    super(
      opts?.message ??
        `Workspace "${workspaceName ?? ""}" cannot use its store (${scheme}:): ${stripStop(detail ?? "the store could not be opened")}.`,
    );
    this.name = "StoreUnavailableError";
    this.reason = opts?.reason ?? null;
  }
}

function stripStop(s: string): string {
  return s.endsWith(".") ? s.slice(0, -1) : s;
}

/**
 * Hide any credential in a `scheme://user:password@host` form (or a mistyped `postgres:/u:p@h`,
 * `postgresql:u:p@h`) before it reaches a message: everything between the authority start and the
 * last "@" is masked, keeping only a user name that precedes a ":". A postgres URL's query string is
 * never shown at all: libpq takes secrets there too (`password=`, `sslpassword=`, `sslkey=`, …).
 */
export function maskStoreUrl(raw: string): string {
  const shown = maskUserinfo(raw);
  if (!/^\s*postgres(?:ql)?:/i.test(shown)) return shown;
  const q = shown.indexOf("?");
  return q < 0 ? shown : `${shown.slice(0, q)}?…`;
}

function maskUserinfo(raw: string): string {
  const at = raw.lastIndexOf("@");
  if (at < 0) return raw;
  const scheme = /^[a-z][a-z0-9+.-]*:\/*/i.exec(raw);
  const authorityStart = scheme ? scheme[0].length : 0;
  if (at < authorityStart) return raw;
  const userinfo = raw.slice(authorityStart, at);
  const colon = userinfo.indexOf(":");
  const kept = colon < 0 ? "" : `${userinfo.slice(0, colon)}:`;
  return `${raw.slice(0, authorityStart)}${kept}***${raw.slice(at)}`;
}

function invalid(raw: string, why?: string): StoreUrlError {
  let shown = maskStoreUrl(raw);
  if (shown.length > 200) shown = `${shown.slice(0, 200)}…`;
  const reason = why ? ` (${why})` : "";
  return new StoreUrlError(`Store URL "${shown}" is not valid${reason}; use one of: ${ACCEPTED_FORMS}.`);
}

const TEMP_LABEL = /^[a-z0-9-]{1,40}$/;
const S3_BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const S3_REGION = /^[a-z0-9-]{1,32}$/;
const GITHUB_OWNER = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const GITHUB_REPO = /^[A-Za-z0-9._-]{1,100}$/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;
const WORKSPACE_ID = /^[0-9A-Za-z]{1,64}$/;
const TEMPLATE = "{id}";
const POSTGRES_ENV = "DRAFTMESH_POSTGRES_URL";

function cleanSegments(raw: string, rest: string, what: string): string {
  const segs = rest.split("/").filter((s) => s !== "");
  if (segs.some((s) => s === "." || s === "..")) throw invalid(raw, `${what} may not contain . or .. segments`);
  return segs.join("/");
}

function countTemplates(s: string): number {
  return s.split(TEMPLATE).length - 1;
}

/**
 * `{id}` is allowed only as a whole path segment of the templatable part (file/temp path, s3 prefix,
 * github dir); every `{id}` in the raw string must sit there, and no other brace may appear in it.
 */
function checkTemplate(raw: string, templatable: string): void {
  const inRaw = countTemplates(raw);
  const segs = templatable.split(/[\\/]/);
  for (const seg of segs) {
    if (seg.includes(TEMPLATE) && seg !== TEMPLATE) {
      throw invalid(raw, `${TEMPLATE} must be a whole path segment`);
    }
  }
  if (inRaw > countTemplates(templatable)) {
    throw invalid(raw, `${TEMPLATE} is allowed only in a folder path, an s3 prefix or a github directory`);
  }
}

/** Split `?query` off (the first "?"); unknown or duplicate keys refused, naming only the key. */
function parseQuery(raw: string, query: string, allowed: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  if (query === "") return out;
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(query);
  } catch {
    throw invalid(raw, "the query string is not valid");
  }
  for (const [key, value] of params) {
    if (!allowed.includes(key)) throw invalid(raw, `unknown option "${safeKey(key)}"`);
    if (out.has(key)) throw invalid(raw, `option "${key}" is given twice`);
    out.set(key, value);
  }
  return out;
}

function safeKey(key: string): string {
  const k = key.length > 40 ? `${key.slice(0, 40)}…` : key;
  return k.replace(/[^\w.-]/g, "?");
}

function parseBool(raw: string, key: string, value: string): boolean {
  if (value === "true") return true;
  if (value === "false") return false;
  throw invalid(raw, `option "${key}" must be true or false`);
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

function parseHttpUrl(raw: string, key: string, value: string, httpsOnlyUnlessLoopback: boolean): string {
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    throw invalid(raw, `option "${key}" must be an http(s) URL`);
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw invalid(raw, `option "${key}" must be an http(s) URL`);
  if (u.username !== "" || u.password !== "") throw invalid(raw, `option "${key}" may not carry credentials`);
  if (httpsOnlyUnlessLoopback && u.protocol === "http:" && !LOOPBACK.has(u.hostname)) {
    throw invalid(raw, `option "${key}" must be https (http is allowed only to a loopback host)`);
  }
  return value;
}

/** Parse a store string (syntax only — opening is the registry's concern). */
export function parseStoreUrl(raw: string, baseDir: string): StoreUrl {
  if (typeof raw !== "string") throw invalid(String(raw));
  const s = raw.trim();
  if (s === "") throw invalid(raw, "it is empty");

  if (s.startsWith("temp:")) {
    const label = s.slice("temp:".length);
    if (label === "") return { scheme: "temp", raw: s, label: null };
    if (label.startsWith("/")) {
      if (label.includes("\0")) throw invalid(raw, "the path contains a NUL byte");
      const rel = cleanSegments(raw, label, "a temp:/ path");
      if (rel === "") throw invalid(raw, "temp:/ needs a path, as in temp:/notes");
      checkTemplate(raw, rel);
      return { scheme: "temp", raw: s, label: null, path: path.join(tempStoreBase(), rel) };
    }
    if (!TEMP_LABEL.test(label)) throw invalid(raw, "a temp: label is 1-40 characters of a-z, 0-9 and -");
    return { scheme: "temp", raw: s, label };
  }

  if (s.startsWith("file:")) {
    let p: string;
    if (s.startsWith("file://")) {
      p = s.slice("file://".length);
      if (!p.startsWith("/")) throw invalid(raw, "file:// needs an absolute path, as in file:///srv/docs");
      try {
        p = decodeURIComponent(p);
      } catch {
        throw invalid(raw, "the path is not valid percent-encoding");
      }
    } else {
      p = s.slice("file:".length);
      if (p === "") throw invalid(raw, "file: needs a path");
    }
    if (p.includes("\0")) throw invalid(raw, "the path contains a NUL byte");
    checkTemplate(raw, p);
    return { scheme: "file", raw: s, path: path.resolve(baseDir, p) };
  }

  if (s.startsWith("s3://")) {
    let rest = s.slice("s3://".length);
    let query = "";
    const q = rest.indexOf("?");
    if (q >= 0) {
      query = rest.slice(q + 1);
      rest = rest.slice(0, q);
    }
    const slash = rest.indexOf("/");
    const bucket = slash < 0 ? rest : rest.slice(0, slash);
    if (!S3_BUCKET.test(bucket) || bucket.includes("..") || /^\d+\.\d+\.\d+\.\d+$/.test(bucket)) {
      throw invalid(raw, "the bucket name must be 3-63 characters of a-z, 0-9, . and -");
    }
    const prefix = slash < 0 ? "" : cleanSegments(raw, rest.slice(slash + 1), "the prefix");
    checkTemplate(raw, prefix);
    const opts = parseQuery(raw, query, ["endpoint", "region", "forcePathStyle", "mirror"]);
    const url: Extract<StoreUrl, { scheme: "s3" }> = { scheme: "s3", raw: s, bucket, prefix };
    const mirror = opts.get("mirror");
    if (mirror !== undefined) url.mirror = parseBool(raw, "mirror", mirror);
    const fps = opts.get("forcePathStyle");
    if (fps !== undefined) url.forcePathStyle = parseBool(raw, "forcePathStyle", fps);
    const endpoint = opts.get("endpoint");
    if (endpoint !== undefined) url.endpoint = parseHttpUrl(raw, "endpoint", endpoint, false);
    const region = opts.get("region");
    if (region !== undefined) {
      if (!S3_REGION.test(region)) throw invalid(raw, `option "region" must be 1-32 characters of a-z, 0-9 and -`);
      url.region = region;
    }
    return url;
  }

  if (s.startsWith("github:")) {
    let body = s.slice(s.startsWith("github://") ? "github://".length : "github:".length);
    // "#branch" may come before or after the "?query".
    let query = "";
    const q = body.indexOf("?");
    if (q >= 0) {
      const h = body.indexOf("#");
      if (h > q) {
        query = body.slice(q + 1, h);
        body = body.slice(0, q) + body.slice(h);
      } else {
        query = body.slice(q + 1);
        body = body.slice(0, q);
      }
    }
    let ref: string | null = null;
    const hash = body.indexOf("#");
    if (hash >= 0) {
      ref = body.slice(hash + 1);
      body = body.slice(0, hash);
      if (ref === "" || /\s/.test(ref)) throw invalid(raw, "the #ref is empty or contains spaces");
    }
    const parts = body.split("/");
    const owner = parts[0] ?? "";
    const repo = parts[1] ?? "";
    if (!GITHUB_OWNER.test(owner) || !GITHUB_REPO.test(repo) || repo === "." || repo === "..") {
      throw invalid(raw, "expected github:owner/repo");
    }
    const dir = cleanSegments(raw, parts.slice(2).join("/"), "the directory");
    checkTemplate(raw, dir);
    const opts = parseQuery(raw, query, ["apiUrl", "tokenEnv"]);
    const url: Extract<StoreUrl, { scheme: "github" }> = { scheme: "github", raw: s, owner, repo, ref, dir };
    const apiUrl = opts.get("apiUrl");
    if (apiUrl !== undefined) url.apiUrl = parseHttpUrl(raw, "apiUrl", apiUrl, true);
    const tokenEnv = opts.get("tokenEnv");
    if (tokenEnv !== undefined) {
      if (!ENV_NAME.test(tokenEnv)) {
        throw invalid(raw, `option "tokenEnv" must be an environment variable name (A-Z, 0-9, _)`);
      }
      url.tokenEnv = tokenEnv;
    }
    return url;
  }

  if (s.startsWith("postgres://") || s.startsWith("postgresql://") || s === "postgres:" || s.startsWith("postgres:?")) {
    const bare = !s.startsWith("postgres://") && !s.startsWith("postgresql://");
    if (countTemplates(s) > 0) throw invalid(raw, `${TEMPLATE} is not allowed in a postgres store`);
    const q = s.indexOf("?");
    const base = q < 0 ? s : s.slice(0, q);
    const query = q < 0 ? "" : s.slice(q + 1);
    // Keep libpq's own params byte-for-byte; take out only DraftMesh's.
    const kept: string[] = [];
    const ours = new Map<string, string>();
    for (const piece of query === "" ? [] : query.split("&")) {
      const eq = piece.indexOf("=");
      let key: string;
      let value: string;
      try {
        key = decodeURIComponent((eq < 0 ? piece : piece.slice(0, eq)).replace(/\+/g, " "));
        value = eq < 0 ? "" : decodeURIComponent(piece.slice(eq + 1).replace(/\+/g, " "));
      } catch {
        throw invalid(raw, "the query string is not valid percent-encoding");
      }
      if (key === "encryption" || key === "kmsKeyArn") {
        if (ours.has(key)) throw invalid(raw, `option "${key}" is given twice`);
        ours.set(key, value);
      } else if (bare) {
        throw invalid(raw, `unknown option "${safeKey(key)}" (bare postgres: takes only encryption and kmsKeyArn)`);
      } else if (piece !== "") {
        kept.push(piece);
      }
    }
    const encryption = ours.get("encryption");
    if (encryption !== undefined && encryption !== "none" && encryption !== "local" && encryption !== "kms") {
      throw invalid(raw, `option "encryption" must be none, local or kms`);
    }
    const kmsKeyArn = ours.get("kmsKeyArn");
    if (encryption === "kms" && (kmsKeyArn === undefined || kmsKeyArn === "")) {
      throw invalid(raw, `encryption=kms needs a kmsKeyArn option`);
    }
    if (encryption !== "kms" && kmsKeyArn !== undefined) {
      throw invalid(raw, `option "kmsKeyArn" is allowed only with encryption=kms`);
    }
    const url: Extract<StoreUrl, { scheme: "postgres" }> = { scheme: "postgres", raw: s, url: "" };
    if (bare) {
      url.fromEnv = true;
    } else {
      let u: URL;
      try {
        u = new URL(s);
      } catch {
        throw invalid(raw, "it is not a valid URL");
      }
      if (u.hostname === "") throw invalid(raw, "it names no host");
      url.url = kept.length === 0 ? base : `${base}?${kept.join("&")}`;
    }
    if (encryption !== undefined) url.encryption = encryption;
    if (kmsKeyArn !== undefined) url.kmsKeyArn = kmsKeyArn;
    return url;
  }

  throw invalid(raw);
}

/**
 * The folder every `temp:/<path>` store lives under: `<os.tmpdir()>/draftmesh-<uid>` — per user, so another
 * local user sharing /tmp cannot plant it (as a symlink or a folder they own) or read what is kept there.
 * (`<os.tmpdir()>/draftmesh` where the platform has no uid.)
 */
export function tempStoreBase(): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  return path.join(os.tmpdir(), uid === null ? "draftmesh" : `draftmesh-${uid}`);
}

/**
 * Make sure tempStoreBase() is a real folder owned by this user and private to it (created 0700; a folder of
 * ours with looser bits is tightened). Refuses (misconfigured) a symlink, a non-folder, or someone else's
 * folder there: nothing is written through it.
 */
async function secureTempBase(workspaceName: string): Promise<void> {
  if (typeof process.getuid !== "function") return;
  const uid = process.getuid();
  const base = tempStoreBase();
  const refuse = (detail: string): StoreUnavailableError =>
    new StoreUnavailableError("temp", workspaceName, detail, { reason: "misconfigured" });
  try {
    await fs.promises.mkdir(path.dirname(base), { recursive: true });
    await fs.promises.mkdir(base, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
      throw new StoreUnavailableError("temp", workspaceName, `the temporary folder ${base} could not be created`, {
        reason: "unreachable",
      });
    }
  }
  const st = await fs.promises.lstat(base);
  if (st.isSymbolicLink() || !st.isDirectory() || st.uid !== uid) {
    throw refuse(`the temporary folder ${base} is not this user's own folder (it is a link, or someone else owns it); remove it`);
  }
  if ((st.mode & 0o077) !== 0) await fs.promises.chmod(base, 0o700);
}

/** The registry's location identity for a github store (owner/repo compared case-insensitively). */
export function githubLocationKey(owner: string, repo: string, branch: string, dir: string): string {
  return `github:${owner.toLowerCase()}/${repo.toLowerCase()}#${branch}:${dir}`;
}

/** Replace every `{id}` in a store string with the workspace id (a ULID-like token). */
export function resolveStoreTemplate(store: string, workspaceId: string): string {
  if (!WORKSPACE_ID.test(workspaceId)) {
    throw new StoreUrlError(`Workspace id is not valid for a store template; ids are 1-64 characters of A-Z, a-z and 0-9.`);
  }
  return store.split(TEMPLATE).join(workspaceId);
}

// ---------- registry ----------

export interface StoreLoaders {
  fs(): Promise<FsAdapterModule>;
  s3(): Promise<S3AdapterModule>;
  github(): Promise<GitHubAdapterModule>;
  postgres(): Promise<PostgresAdapterModule>;
}
type LoaderKind = keyof StoreLoaders;

// Non-literal specifiers: typecheck does not need the adapter packages at build time.
const FS_SPEC: string = "@draftmesh/store-fs";
const S3_SPEC: string = "@draftmesh/store-s3";
const GITHUB_SPEC: string = "@draftmesh/store-github";
const POSTGRES_SPEC: string = "@draftmesh/store-postgres";

const DEFAULT_LOADERS: StoreLoaders = {
  fs: async () => (await import(FS_SPEC)) as FsAdapterModule,
  s3: async () => (await import(S3_SPEC)) as S3AdapterModule,
  github: async () => (await import(GITHUB_SPEC)) as GitHubAdapterModule,
  postgres: async () => (await import(POSTGRES_SPEC)) as PostgresAdapterModule,
};

function loaderKind(url: StoreUrl): LoaderKind | null {
  switch (url.scheme) {
    case "temp":
      return url.path ? "fs" : null;
    case "file":
      return "fs";
    case "s3":
      return "s3";
    case "github":
      return "github";
    case "postgres":
      return "postgres";
  }
}

const MEMORY_DESCRIPTION = "temporary memory store — contents are lost when the server stops";

function folderLabel(p: string): string {
  const segs = p.split(/[\\/]/).filter((x) => x !== "");
  const dm = segs.lastIndexOf(".draftmesh");
  if (dm >= 0 && segs[dm + 1] === "workspaces") {
    return `managed folder inside "${segs[dm - 1] ?? ""}"`;
  }
  const last = segs[segs.length - 1] ?? "";
  if (last === TEMPLATE) return `managed folder inside "${segs[segs.length - 2] ?? ""}"`;
  return `local folder "${last}"`;
}

function postgresLabel(connection: string | undefined): string | null {
  if (connection === undefined || connection === "") return null;
  try {
    const u = new URL(connection);
    if (u.hostname === "") return null;
    let db = u.pathname.replace(/^\/+/, "");
    try {
      db = decodeURIComponent(db);
    } catch {
      /* keep raw */
    }
    return db === "" ? `Postgres ${u.hostname}` : `Postgres ${u.hostname}/${db}`;
  } catch {
    return null;
  }
}

/** Drop a templated tail (`.draftmesh/workspaces/{id}` or a `{id}` segment) from an s3 prefix / github dir. */
function untemplated(p: string): { shown: string; managed: boolean } {
  const segs = p.split("/").filter((x) => x !== "");
  const dm = segs.indexOf(".draftmesh");
  if (dm >= 0 && segs[dm + 1] === "workspaces") return { shown: segs.slice(0, dm).join("/"), managed: true };
  const t = segs.indexOf(TEMPLATE);
  if (t >= 0) return { shown: segs.slice(0, t).join("/"), managed: true };
  return { shown: segs.join("/"), managed: false };
}

interface Entry {
  promise: Promise<VersionBackend>;
  opened: OpenedStore | null;
  key: string | null;
}

export function createStoreRegistry(opts: {
  baseDir: string;
  installId: string;
  env?: Readonly<Record<string, string | undefined>>;
  log?: (line: string) => void;
  loaders?: Partial<StoreLoaders>;
  onExternalCommit?(workspaceId: string, notice: ExternalCommitNotice): void;
}): StoreRegistry {
  const env = opts.env ?? process.env;
  const log = opts.log ?? (() => {});
  const loaders: StoreLoaders = { ...DEFAULT_LOADERS, ...opts.loaders };
  let memory: MemoryVersionStore | null = null;
  const entries = new Map<string, Entry>();
  /** location key → workspace id holding it. */
  const claims = new Map<string, string>();
  const modules = new Map<LoaderKind, Promise<unknown>>();
  /** Bumped by close(): an open still in flight then must not re-claim a location. */
  let generation = 0;

  const memoryStore = (): MemoryVersionStore => {
    if (memory === null) memory = createMemoryVersionStore();
    return memory;
  };

  async function load<K extends LoaderKind>(kind: K, url: StoreUrl): Promise<Awaited<ReturnType<StoreLoaders[K]>>> {
    let p = modules.get(kind);
    if (p === undefined) {
      p = (async () => loaders[kind]())();
      modules.set(kind, p);
    }
    try {
      return (await p) as Awaited<ReturnType<StoreLoaders[K]>>;
    } catch (err) {
      if (modules.get(kind) === p) modules.delete(kind);
      log(`store: @draftmesh/store-${kind} failed to load: ${maskText(errMessage(err))}`);
      // Phase 7 (E7): a missing optional package (pg, @aws-sdk/client-s3) keeps its own
      // message, which names the package and the install command.
      if (err instanceof OptionalModuleMissingError) {
        throw new StoreUnavailableError(url.scheme, null, undefined, { reason: "not_installed", message: err.message });
      }
      throw new StoreUnavailableError(url.scheme, null, undefined, {
        reason: "not_installed",
        message: `Store "${url.scheme}:" needs the @draftmesh/store-${kind} package, which is not installed in this build.`,
      });
    }
  }

  async function realpathNearest(p: string): Promise<string> {
    let cur = path.resolve(p);
    const rest: string[] = [];
    for (;;) {
      try {
        const real = await fs.promises.realpath(cur);
        return rest.length === 0 ? real : path.join(real, ...rest.reverse());
      } catch {
        const parent = path.dirname(cur);
        if (parent === cur) return path.resolve(p);
        rest.push(path.basename(cur));
        cur = parent;
      }
    }
  }

  async function locationKey(url: StoreUrl): Promise<string | null> {
    switch (url.scheme) {
      case "temp":
        return url.path ? `fs:${await realpathNearest(url.path)}` : null;
      case "file":
        return `fs:${await realpathNearest(url.path)}`;
      case "s3":
        return `s3://${url.bucket}/${url.prefix}`;
      case "github":
        // A null ref is settled to the resolved default branch after the open (OpenedStore.location).
        return githubLocationKey(url.owner, url.repo, url.ref ?? "", url.dir);
      case "postgres":
        return null;
    }
  }

  /** Is `key` already held by another workspace (same location, or an fs nesting either way)? */
  function conflicts(key: string, workspaceId: string): boolean {
    for (const [other, holder] of claims) {
      if (holder === workspaceId) continue;
      if (other === key) return true;
      if (!key.startsWith("fs:") || !other.startsWith("fs:")) continue;
      const a = key.slice(3);
      const b = other.slice(3);
      const nested = (outer: string, inner: string): boolean => {
        const rel = path.relative(outer, inner);
        if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return false;
        // A nested root under a dot segment (the .draftmesh/workspaces/{id} slot) is invisible to the parent.
        return !rel.split(path.sep).some((seg) => seg.startsWith("."));
      };
      if (nested(a, b) || nested(b, a)) return true;
    }
    return false;
  }

  async function open(workspace: { id: string; name: string; store: string }, entry: Entry): Promise<VersionBackend> {
    // Only a templated store needs (and validates) the id.
    const store = workspace.store.includes(TEMPLATE) ? resolveStoreTemplate(workspace.store, workspace.id) : workspace.store;
    const url = parseStoreUrl(store, opts.baseDir);
    if (url.scheme === "temp" && !url.path) return memoryStore().backendFor(opts.installId, workspace.id);

    const startedIn = generation;
    if (url.scheme === "temp") await secureTempBase(workspace.name);
    const key = await locationKey(url);
    if (startedIn !== generation) {
      throw new StoreUnavailableError(url.scheme, workspace.name, "the server is shutting down", { reason: "unreachable" });
    }
    if (key !== null) {
      if (conflicts(key, workspace.id)) {
        throw new StoreUnavailableError(url.scheme, workspace.name, "another workspace already uses this location", {
          reason: "location_in_use",
        });
      }
      claims.set(key, workspace.id);
      entry.key = key;
    }

    const ctx: StoreOpenContext = {
      workspaceId: workspace.id,
      workspaceName: workspace.name,
      env,
      log,
      onExternalCommit: (notice) => opts.onExternalCommit?.(workspace.id, notice),
    };

    let connectionString = "";
    if (url.scheme === "postgres") {
      connectionString = url.fromEnv ? (env[POSTGRES_ENV] ?? "") : url.url;
      if (connectionString === "") {
        throw new StoreUnavailableError(url.scheme, workspace.name, `set ${POSTGRES_ENV} to its connection string`, {
          reason: "misconfigured",
        });
      }
    }

    let opened: OpenedStore;
    try {
      switch (url.scheme) {
        case "temp":
          opened = await (await load("fs", url)).openFsStore({ root: url.path as string, durable: false, ctx });
          break;
        case "file":
          opened = await (await load("fs", url)).openFsStore({ root: url.path, durable: true, ctx });
          break;
        case "s3": {
          const location: S3Location = {
            bucket: url.bucket,
            prefix: url.prefix,
            mirror: url.mirror ?? false,
            endpoint: url.endpoint ?? null,
            region: url.region ?? null,
            forcePathStyle: url.forcePathStyle ?? null,
          };
          opened = await (await load("s3", url)).openS3Store({ location, ctx });
          break;
        }
        case "github":
          opened = await (await load("github", url)).openGitHubStore({
            location: {
              owner: url.owner,
              repo: url.repo,
              ref: url.ref,
              dir: url.dir,
              apiUrl: url.apiUrl ?? "https://api.github.com",
              tokenEnv: url.tokenEnv ?? null,
            },
            ctx,
          });
          break;
        case "postgres":
          opened = await (await load("postgres", url)).openPostgresStore({
            location: {
              connectionString,
              encryption: url.encryption ?? "none",
              kmsKeyArn: url.kmsKeyArn ?? null,
            },
            installId: opts.installId,
            ctx,
          });
          break;
        default:
          throw new Error("unreachable store scheme");
      }
    } catch (err) {
      // StoreOpenError (adapters), loader refusals and our own refusals pass through unchanged.
      if ((err as { code?: unknown } | null)?.code === "store_unavailable") throw err;
      log(`store: workspace ${workspace.id} (${url.scheme}:) failed to open: ${maskText(errMessage(err))}`);
      throw new StoreUnavailableError(url.scheme, workspace.name);
    }
    // Re-claim the location as the open SETTLED it: a folder that did not exist when its key was first taken
    // now has its on-disk spelling (a case-folding volume can make ./Notes and ./notes/team one tree), and a
    // github store without #ref now names its resolved default branch. A conflict found now closes the store.
    const claimedKey = entry.key;
    if (claimedKey !== null) {
      const settled: string =
        opened.location ?? (url.scheme === "file" || url.scheme === "temp" ? ((await locationKey(url)) ?? claimedKey) : claimedKey);
      if (claims.get(claimedKey) === workspace.id) claims.delete(claimedKey);
      entry.key = null;
      const refusal =
        startedIn !== generation
          ? new StoreUnavailableError(url.scheme, workspace.name, "the server is shutting down", { reason: "unreachable" })
          : conflicts(settled, workspace.id)
            ? new StoreUnavailableError(url.scheme, workspace.name, "another workspace already uses this location", {
                reason: "location_in_use",
              })
            : null;
      if (refusal !== null) {
        await opened.close().catch((err: unknown) => log(`store: close failed: ${maskText(errMessage(err))}`));
        throw refusal;
      }
      claims.set(settled, workspace.id);
      entry.key = settled;
    }
    entry.opened = opened;
    return opened.backend;
  }

  function release(workspaceId: string, entry: Entry): void {
    if (entries.get(workspaceId) === entry) entries.delete(workspaceId);
    if (entry.key !== null && claims.get(entry.key) === workspaceId) claims.delete(entry.key);
  }

  function storageFact(store: string): WorkspaceStorageFact {
    const url = parseStoreUrl(store, opts.baseDir);
    switch (url.scheme) {
      case "temp":
        return url.path
          ? { kind: "temp", durable: false, label: "temporary folder" }
          : { kind: "temp", durable: false, label: "temporary memory store" };
      case "file":
        return { kind: "file", durable: true, label: folderLabel(url.path) };
      case "s3": {
        const p = untemplated(url.prefix);
        const where = `S3 bucket ${url.bucket}${p.shown ? `/${p.shown}` : ""}`;
        return { kind: "s3", durable: true, label: p.managed ? `managed folder inside ${where}` : where };
      }
      case "github": {
        const d = untemplated(url.dir);
        const where = `GitHub ${url.owner}/${url.repo}${d.shown ? `/${d.shown}` : ""}${url.ref ? ` (${url.ref})` : ""}`;
        return { kind: "github", durable: true, label: d.managed ? `managed folder inside ${where}` : where };
      }
      case "postgres":
        return {
          kind: "postgres",
          durable: true,
          label:
            postgresLabel(url.fromEnv ? env[POSTGRES_ENV] : url.url) ??
            (url.fromEnv ? `Postgres (from ${POSTGRES_ENV})` : "Postgres"),
        };
    }
  }

  return {
    backendFor(workspace) {
      const cached = entries.get(workspace.id);
      if (cached !== undefined) return cached.promise;
      const entry: Entry = { promise: undefined as unknown as Promise<VersionBackend>, opened: null, key: null };
      // Set before any await: concurrent callers share one open.
      entry.promise = open(workspace, entry).catch((err: unknown) => {
        release(workspace.id, entry);
        throw err;
      });
      entries.set(workspace.id, entry);
      return entry.promise;
    },

    assertAvailable(store) {
      parseStoreUrl(store, opts.baseDir);
    },

    async prepare(store) {
      const url = parseStoreUrl(store, opts.baseDir);
      const kind = loaderKind(url);
      if (kind !== null) await load(kind, url);
    },

    describe(store) {
      const url = parseStoreUrl(store, opts.baseDir);
      if (url.scheme === "temp" && !url.path) return MEMORY_DESCRIPTION;
      return storageFact(store).label;
    },

    storageFact,

    async close() {
      generation += 1;
      const all = [...entries.values()];
      entries.clear();
      claims.clear();
      memory = null;
      await Promise.allSettled(all.map((e) => e.promise));
      const results = await Promise.allSettled(
        all.filter((e) => e.opened !== null).map((e) => (e.opened as OpenedStore).close()),
      );
      for (const r of results) {
        if (r.status === "rejected") log(`store: close failed: ${maskText(errMessage(r.reason))}`);
      }
    },
  };
}

/** Mask the password of every `scheme://user:password@` inside free text (log lines). */
function maskText(text: string): string {
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/)([^\s:/@]*):[^\s@]*@/gi, "$1$2:***@");
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
