// The SCIM 2.0 message format (RFC 7643, RFC 7644), as far as a directory needs it to keep people in
// step: reading a user from a request, PATCH operations and filters. Pure: no store, no HTTP.
//
// Lenient where Entra ID and Okta are loose with the standard: names and operations match in any case,
// `active` may be the string "False", and attributes DraftMesh has no use for are ignored rather than
// refused, and never kept.

import type { DirectoryProfile } from "@draftmesh/platform/meta/meta-store";
import { validateEmail } from "@draftmesh/server/auth/providers/builtin-core";
import { foldsOnlyAscii } from "@draftmesh/server/auth/providers/external-membership";

export const USER_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:User";
export const LIST_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:ListResponse";
export const ERROR_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:Error";

const MAX_TEXT_LENGTH = 512;
const MAX_EMAILS = 20;
const MAX_OPERATIONS = 100;
const CONTROL_CHARS = /\p{Cc}/u;

export type ScimErrorType = "invalidFilter" | "uniqueness" | "invalidSyntax" | "invalidPath" | "noTarget" | "invalidValue" | "mutability";

/** A refusal in SCIM's own terms. The detail goes to the directory's log, so it holds no secret. */
export class ScimError extends Error {
  constructor(readonly status: number, detail: string, readonly scimType?: ScimErrorType) {
    super(detail);
    this.name = "ScimError";
  }
}

const invalid = (detail: string): ScimError => new ScimError(400, detail, "invalidValue");

/** What DraftMesh keeps about a person, as the directory describes them. */
export interface ScimUser {
  userName: string;
  externalId: string | null;
  active: boolean;
  profile: DirectoryProfile;
}

type Json = Record<string, unknown>;
type Email = NonNullable<DirectoryProfile["emails"]>[number];
type NamePart = "formatted" | "givenName" | "familyName";
const NAME_PARTS: readonly NamePart[] = ["formatted", "givenName", "familyName"];

function asObject(value: unknown): Json | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Json) : null;
}

/** Attribute names are case-insensitive. */
function field(obj: Json, name: string): unknown {
  if (Object.hasOwn(obj, name)) return obj[name];
  const wanted = name.toLowerCase();
  const key = Object.keys(obj).find((k) => k.toLowerCase() === wanted);
  return key === undefined ? undefined : obj[key];
}

/** Trimmed text; undefined when absent or empty. */
function text(value: unknown, name: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw invalid(`${name} must be text.`);
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  if (trimmed.length > MAX_TEXT_LENGTH || CONTROL_CHARS.test(trimmed)) throw invalid(`${name} is too long or has characters that cannot be used.`);
  return trimmed;
}

/** Entra ID sends "True" and "False" as text unless its tenant URL opts out. */
function flag(value: unknown, name: string): boolean {
  if (typeof value === "boolean") return value;
  const word = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (word === "true") return true;
  if (word === "false") return false;
  throw invalid(`${name} must be true or false.`);
}

function readName(value: unknown): DirectoryProfile["name"] {
  if (value === undefined || value === null) return undefined;
  const raw = asObject(value);
  if (raw === null) throw invalid("name must be an object.");
  const name: NonNullable<DirectoryProfile["name"]> = {};
  for (const part of NAME_PARTS) {
    const read = text(field(raw, part), `name.${part}`);
    if (read !== undefined) name[part] = read;
  }
  return Object.keys(name).length > 0 ? name : undefined;
}

function readEmail(raw: unknown): Email | null {
  const entry = typeof raw === "string" ? { value: raw } : asObject(raw);
  if (entry === null) throw invalid("emails must be a list of addresses.");
  const value = text(field(entry, "value"), "emails.value");
  if (value === undefined) return null;
  const type = text(field(entry, "type"), "emails.type");
  const primary = field(entry, "primary");
  return {
    value,
    ...(type !== undefined ? { type } : {}),
    ...(primary !== undefined && primary !== null && flag(primary, "emails.primary") ? { primary: true } : {}),
  };
}

function readEmails(value: unknown): Email[] {
  if (value === undefined || value === null) return [];
  const list = Array.isArray(value) ? value : [value];
  if (list.length > MAX_EMAILS) throw invalid("There are too many emails.");
  return list.map(readEmail).filter((e): e is Email => e !== null);
}

/** A whole user, from POST or PUT. `active` keeps its present value when the request leaves it out. */
export function readUser(body: unknown, present: { active: boolean }): ScimUser {
  const raw = asObject(body);
  if (raw === null) throw new ScimError(400, "The request body must be a JSON object.", "invalidSyntax");
  const userName = text(field(raw, "userName"), "userName");
  if (userName === undefined) throw invalid("userName is required.");
  const displayName = text(field(raw, "displayName"), "displayName");
  const name = readName(field(raw, "name"));
  const emails = readEmails(field(raw, "emails"));
  const active = field(raw, "active");
  return {
    userName,
    externalId: text(field(raw, "externalId"), "externalId") ?? null,
    active: active === undefined || active === null ? present.active : flag(active, "active"),
    profile: {
      ...(displayName !== undefined ? { displayName } : {}),
      ...(name !== undefined ? { name } : {}),
      ...(emails.length > 0 ? { emails } : {}),
    },
  };
}

/** The address a person signs in with: the primary one, else the work one, else the first, else userName. */
export function emailOf(user: Pick<ScimUser, "userName" | "profile">): string {
  const emails = user.profile.emails ?? [];
  const chosen = emails.find((e) => e.primary) ?? emails.find((e) => e.type?.toLowerCase() === "work") ?? emails[0];
  const raw = chosen?.value ?? user.userName;
  const email = validateEmail(raw);
  // An address that folds beyond A-Z could be taken for somebody else's; signing in refuses it too.
  if (email === null || !foldsOnlyAscii(raw, email)) {
    throw invalid("This person has no email address DraftMesh can use. Send one in emails, or as userName.");
  }
  return email;
}

/** The name the directory gives a person, if it gives one. */
export function nameOf(profile: DirectoryProfile): string | null {
  const { displayName, name } = profile;
  const parts = [name?.givenName, name?.familyName].filter((p) => p !== undefined).join(" ");
  return displayName ?? name?.formatted ?? (parts === "" ? null : parts);
}

// ---------------------------------------------------------------------------
// PATCH
// ---------------------------------------------------------------------------

const PATCH_VERBS = ["add", "replace", "remove"] as const;
type PatchVerb = (typeof PATCH_VERBS)[number];

interface PatchPath { attribute: string; where: ((e: Email) => boolean) | null; sub: string | null }

/** `attribute`, `attribute.sub` or `attribute[field eq "value"].sub`, with or without the schema in front. */
function readPath(raw: string): PatchPath {
  let path = raw.trim();
  if (path.toLowerCase().startsWith(`${USER_SCHEMA.toLowerCase()}:`)) path = path.slice(USER_SCHEMA.length + 1);
  // Another schema's attribute (the enterprise extension): nothing DraftMesh keeps.
  if (path.toLowerCase().startsWith("urn:")) return { attribute: path.toLowerCase(), where: null, sub: null };
  const m = /^([a-z$][\w$-]*)(?:\[(.*)\])?(?:\.([a-z$][\w$-]*))?$/i.exec(path);
  if (m === null) throw new ScimError(400, "This path is not one DraftMesh can read.", "invalidPath");
  const attribute = m[1]!.toLowerCase();
  return {
    attribute,
    where: m[2] === undefined || attribute !== "emails" ? null : emailTest(m[2]),
    sub: m[3]?.toLowerCase() ?? null,
  };
}

function emailTest(filter: string): (e: Email) => boolean {
  const m = /^\s*(type|value|primary)\s+eq\s+(?:"([^"]*)"|(true|false))\s*$/i.exec(filter);
  if (m === null) throw new ScimError(400, "This path is not one DraftMesh can read.", "invalidPath");
  const key = m[1]!.toLowerCase();
  const wanted = (m[2] ?? m[3] ?? "").toLowerCase();
  if (key === "primary") return (e) => (e.primary === true) === (wanted === "true");
  return (e) => (key === "type" ? e.type : e.value)?.toLowerCase() === wanted;
}

function patchName(draft: Json, sub: string | null, verb: PatchVerb, value: unknown): void {
  if (sub === null) {
    if (verb === "remove") delete draft["name"];
    // Parts that are not mentioned stay: Entra ID sends them one at a time.
    else draft["name"] = { ...asObject(draft["name"]), ...readName(value) };
    return;
  }
  const part = NAME_PARTS.find((p) => p.toLowerCase() === sub);
  if (part === undefined) return;
  const name: Json = { ...asObject(draft["name"]) };
  if (verb === "remove") delete name[part];
  else name[part] = value;
  draft["name"] = name;
}

function patchEmails(draft: Json, path: PatchPath, verb: PatchVerb, value: unknown, filterType: string | null): void {
  const emails = [...((draft["emails"] as Email[] | undefined) ?? [])];
  const { where, sub } = path;
  if (where === null && sub === null) {
    if (verb === "remove") draft["emails"] = [];
    else if (verb === "replace") draft["emails"] = readEmails(value);
    else {
      const added = readEmails(value).filter((n) => !emails.some((e) => e.value === n.value && e.type === n.type));
      // At most one address is the primary one, and the latest to say so is.
      const kept = added.some((e) => e.primary) ? emails.map(({ primary: _, ...e }) => e) : emails;
      draft["emails"] = [...kept, ...added];
    }
    return;
  }
  const matches = where ?? (() => true);
  if (verb === "remove" && (sub === null || sub === "value")) {
    draft["emails"] = emails.filter((e) => !matches(e));
    return;
  }
  const change = (e: Partial<Email>): Email[] => {
    const next: Json = sub === null ? { ...e, ...asObject(value) } : { ...e };
    if (sub !== null && verb === "remove") delete next[sub];
    else if (sub !== null) next[sub] = value;
    return readEmails(next);
  };
  if (emails.some(matches)) draft["emails"] = emails.flatMap((e) => (matches(e) ? change(e) : [e]));
  // Entra ID replaces emails[type eq "work"].value also for someone who has none yet.
  else if (verb !== "remove") draft["emails"] = [...emails, ...change(filterType !== null ? { type: filterType } : {})];
}

function applyOne(draft: Json, verb: PatchVerb, rawPath: string, value: unknown): void {
  const path = readPath(rawPath);
  switch (path.attribute) {
    case "username":
      draft["userName"] = verb === "remove" ? undefined : value;
      return;
    case "externalid":
      draft["externalId"] = verb === "remove" ? undefined : value;
      return;
    case "displayname":
      draft["displayName"] = verb === "remove" ? undefined : value;
      return;
    case "active":
      if (verb === "remove") throw invalid("active cannot be removed; set it to false.");
      draft["active"] = flag(value, "active");
      return;
    case "name":
      patchName(draft, path.sub, verb, value);
      return;
    case "emails":
      patchEmails(draft, path, verb, value, /\[\s*type\s+eq\s+"([^"]+)"\s*\]/i.exec(rawPath)?.[1] ?? null);
      return;
    default:
      return;
  }
}

/** The user after a PatchOp message. Operations apply in order; nothing is kept when one is refused. */
export function patchUser(user: ScimUser, body: unknown): ScimUser {
  const raw = asObject(body);
  const operations = raw === null ? undefined : field(raw, "Operations");
  if (!Array.isArray(operations) || operations.length === 0) {
    throw new ScimError(400, "A PATCH needs a list of Operations.", "invalidSyntax");
  }
  if (operations.length > MAX_OPERATIONS) throw new ScimError(400, "There are too many Operations.", "invalidSyntax");
  const draft: Json = { userName: user.userName, externalId: user.externalId, active: user.active, ...structuredClone(user.profile) };
  for (const entry of operations) {
    const operation = asObject(entry);
    const word = operation === null ? undefined : field(operation, "op");
    const verb = typeof word === "string" ? PATCH_VERBS.find((v) => v === word.trim().toLowerCase()) : undefined;
    if (operation === null || verb === undefined) throw new ScimError(400, "Each operation must be add, replace or remove.", "invalidSyntax");
    const path = field(operation, "path");
    const value = field(operation, "value");
    if (typeof path === "string" && path.trim() !== "") {
      applyOne(draft, verb, path, value);
      continue;
    }
    // Without a path, the value holds the attributes; Entra ID also writes "name.givenName" as a key.
    const attributes = asObject(value);
    if (verb === "remove" || attributes === null) throw new ScimError(400, "This operation needs a path.", "noTarget");
    for (const [key, v] of Object.entries(attributes)) {
      if (key.toLowerCase() !== "schemas") applyOne(draft, verb, key, v);
    }
  }
  return readUser(draft, user);
}

// ---------------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------------

export interface UserFilter { id?: string; userName?: string; externalId?: string; email?: string }

const FILTER_FIELDS: Readonly<Record<string, keyof UserFilter>> = {
  "id": "id",
  "username": "userName",
  "externalid": "externalId",
  "emails": "email",
  "emails.value": "email",
};
const FILTER_TERM = /^\s*([\w$.:-]+(?:\[\s*type\s+eq\s+"work"\s*\]\.value)?)\s+eq\s+("(?:[^"\\]|\\.)*")\s*(?:$|and\s+(?=\S))/i;

/** `attribute eq "value"`, several joined by `and`: what directories ask to find a person. null = nobody can match. */
export function readFilter(filter: string): UserFilter | null {
  const found: UserFilter = {};
  let rest = filter;
  do {
    const m = FILTER_TERM.exec(rest);
    const attribute = m?.[1]!.toLowerCase().replace(`${USER_SCHEMA.toLowerCase()}:`, "").replace(/^emails\[.*\]\.value$/, "emails.value");
    const key = attribute === undefined ? undefined : FILTER_FIELDS[attribute];
    let value: unknown;
    try {
      value = JSON.parse(m?.[2] ?? "null");
    } catch {
      value = null;
    }
    if (m === null || key === undefined || typeof value !== "string") {
      throw new ScimError(400, "Filters can compare userName, externalId, id or emails with eq, joined by and.", "invalidFilter");
    }
    if (found[key] !== undefined && found[key] !== value) return null;
    found[key] = value;
    rest = rest.slice(m[0].length);
  } while (rest !== "");
  return found;
}
