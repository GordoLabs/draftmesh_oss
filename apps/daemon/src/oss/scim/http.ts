// The SCIM 2.0 endpoint a company's directory (Entra ID, Okta, …) sends its people to: /scim/v2/*.
// The front hands over every /scim path after its Host allowlist, with the cookie already dropped.
// The token from Settings → Members → Directory sync is the only credential, and it opens nothing else.
//
// People only. Groups are refused in words an admin can act on: roles are given in DraftMesh.

import type * as http from "node:http";
import type { DirectoryUserRecord } from "@draftmesh/platform/meta/meta-store";
import { bearerFrom } from "../bearer-auth.js";
import type { ScimDirectory } from "./directory.js";
import { ERROR_SCHEMA, LIST_SCHEMA, patchUser, readFilter, readUser, ScimError, USER_SCHEMA } from "./protocol.js";

export const SCIM_PATH = "/scim/v2";
export const MAX_SCIM_BODY_BYTES = 256 * 1024;
const DEFAULT_PAGE = 100;
const MAX_PAGE = 200;
const SCHEMA_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:Schema";
const RESOURCE_TYPE_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:ResourceType";
const CONFIG_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig";

type Json = Record<string, unknown>;
interface Answer { status: number; body?: unknown; headers?: Record<string, string> }

export interface ScimHandlerOptions {
  directory: ScimDirectory;
  publicOrigin(): string;
}

export type ScimHandler = (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>;

function send(res: http.ServerResponse, { status, body, headers }: Answer): void {
  const payload = body === undefined ? "" : JSON.stringify(body);
  res.writeHead(status, {
    "Cache-Control": "no-store",
    ...(body === undefined ? {} : { "Content-Type": "application/scim+json", "Content-Length": Buffer.byteLength(payload) }),
    ...headers,
  });
  res.end(payload);
}

function errorAnswer(err: ScimError): Answer {
  return {
    status: err.status,
    body: {
      schemas: [ERROR_SCHEMA],
      status: String(err.status),
      ...(err.scimType !== undefined ? { scimType: err.scimType } : {}),
      detail: err.message,
    },
  };
}

function listAnswer(resources: readonly unknown[], total = resources.length, startIndex = 1): Answer {
  return {
    status: 200,
    body: { schemas: [LIST_SCHEMA], totalResults: total, startIndex, itemsPerPage: resources.length, Resources: resources },
  };
}

async function readBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    total += chunk.length;
    // Keep reading, so the refusal can be answered on this connection.
    if (total <= MAX_SCIM_BODY_BYTES) chunks.push(chunk);
  }
  if (total > MAX_SCIM_BODY_BYTES) throw new ScimError(413, "The request is too large.");
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ScimError(400, "The request body must be JSON.", "invalidSyntax");
  }
}

/** A whole number from the query; the standard reads anything below `min` as `min`. */
function numberParam(url: URL, name: string, fallback: number, min: number): number {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === "") return fallback;
  if (!/^-?\d{1,9}$/.test(raw)) throw new ScimError(400, `${name} must be a whole number.`, "invalidValue");
  return Math.max(min, Number(raw));
}

const attribute = (name: string, type: string, extra: Json = {}): Json => ({
  name, type, multiValued: false, required: false, caseExact: false, mutability: "readWrite", returned: "default", uniqueness: "none", ...extra,
});

export function createScimHandler(opts: ScimHandlerOptions): ScimHandler {
  const { directory } = opts;
  const at = (path: string): string => `${opts.publicOrigin().replace(/\/+$/, "")}${SCIM_PATH}${path}`;

  const userJson = (u: DirectoryUserRecord): Json => ({
    schemas: [USER_SCHEMA],
    id: u.id,
    ...(u.externalId !== null ? { externalId: u.externalId } : {}),
    userName: u.userName,
    ...u.profile,
    active: u.active,
    meta: {
      resourceType: "User",
      created: new Date(u.createdAt).toISOString(),
      lastModified: new Date(u.updatedAt).toISOString(),
      location: at(`/Users/${u.id}`),
    },
  });

  const serviceConfig = (): Json => ({
    schemas: [CONFIG_SCHEMA],
    patch: { supported: true },
    bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
    filter: { supported: true, maxResults: MAX_PAGE },
    changePassword: { supported: false },
    sort: { supported: false },
    etag: { supported: false },
    authenticationSchemes: [
      { type: "oauthbearertoken", name: "Bearer token", description: "The token from Settings → Members → Directory sync.", primary: true },
    ],
    meta: { resourceType: "ServiceProviderConfig", location: at("/ServiceProviderConfig") },
  });

  const userType = (): Json => ({
    schemas: [RESOURCE_TYPE_SCHEMA],
    id: "User",
    name: "User",
    endpoint: "/Users",
    schema: USER_SCHEMA,
    meta: { resourceType: "ResourceType", location: at("/ResourceTypes/User") },
  });

  const userSchema = (): Json => ({
    schemas: [SCHEMA_SCHEMA],
    id: USER_SCHEMA,
    name: "User",
    description: "A person who can sign in to DraftMesh",
    attributes: [
      attribute("userName", "string", { required: true, uniqueness: "server" }),
      attribute("externalId", "string", { caseExact: true }),
      attribute("displayName", "string"),
      attribute("name", "complex", {
        subAttributes: [attribute("formatted", "string"), attribute("givenName", "string"), attribute("familyName", "string")],
      }),
      attribute("emails", "complex", {
        multiValued: true,
        subAttributes: [attribute("value", "string"), attribute("type", "string"), attribute("primary", "boolean")],
      }),
      attribute("active", "boolean"),
    ],
    meta: { resourceType: "Schema", location: at(`/Schemas/${USER_SCHEMA}`) },
  });

  /** One of a fixed list of descriptions: all of them, or the one with this id. */
  function described(all: Json[], id: string | undefined): Answer {
    if (id === undefined) return listAnswer(all);
    const one = all.find((d) => String(d["id"]).toLowerCase() === id.toLowerCase());
    if (one === undefined) throw new ScimError(404, "There is nothing at this address.");
    return { status: 200, body: one };
  }

  async function users(req: http.IncomingMessage, url: URL, id: string | undefined): Promise<Answer | null> {
    if (id === undefined) {
      if (req.method === "POST") {
        const created = userJson(await directory.create(readUser(await readBody(req), { active: true })));
        return { status: 201, body: created, headers: { Location: (created["meta"] as { location: string }).location } };
      }
      if (req.method !== "GET") return null;
      const rawFilter = url.searchParams.get("filter") ?? "";
      const filter = rawFilter.trim() === "" ? {} : readFilter(rawFilter);
      const startIndex = numberParam(url, "startIndex", 1, 1);
      const count = Math.min(MAX_PAGE, numberParam(url, "count", DEFAULT_PAGE, 0));
      if (filter === null) return listAnswer([], 0, startIndex);
      const found = await directory.find(filter, startIndex - 1, count);
      return listAnswer(found.users.map(userJson), found.total, startIndex);
    }
    switch (req.method) {
      case "GET":
        return { status: 200, body: userJson(await directory.get(id)) };
      case "PUT": {
        const body = await readBody(req);
        return { status: 200, body: userJson(await directory.update(id, (present) => readUser(body, present))) };
      }
      case "PATCH": {
        const body = await readBody(req);
        return { status: 200, body: userJson(await directory.update(id, (present) => patchUser(present, body))) };
      }
      case "DELETE":
        await directory.remove(id);
        return { status: 204 };
      default:
        return null;
    }
  }

  async function route(req: http.IncomingMessage): Promise<Answer> {
    const url = new URL(req.url ?? "/", "http://scim.invalid");
    const token = bearerFrom(req.headers);
    if (token === null || !(await directory.verify(token))) {
      return {
        ...errorAnswer(new ScimError(401, "The token is wrong, was replaced, or directory sync is turned off.")),
        headers: { "WWW-Authenticate": 'Bearer realm="draftmesh-scim"' },
      };
    }
    const [resource, rawId, ...more] = url.pathname.startsWith(`${SCIM_PATH}/`)
      ? url.pathname.slice(SCIM_PATH.length + 1).replace(/\/$/, "").split("/")
      : [];
    let id: string | undefined;
    try {
      id = rawId === undefined ? undefined : decodeURIComponent(rawId);
    } catch {
      throw new ScimError(404, "There is nothing at this address.");
    }
    let answer: Answer | null = null;
    switch (more.length > 0 ? undefined : resource?.toLowerCase()) {
      case "users":
        answer = await users(req, url, id);
        break;
      case "groups":
        throw new ScimError(501, "DraftMesh syncs people, not groups. Turn off group provisioning, and give roles in DraftMesh.");
      case "serviceproviderconfig":
        if (req.method === "GET" && id === undefined) answer = { status: 200, body: serviceConfig() };
        break;
      case "resourcetypes":
        if (req.method === "GET") answer = described([userType()], id);
        break;
      case "schemas":
        if (req.method === "GET") answer = described([userSchema()], id);
        break;
      default:
        throw new ScimError(404, "There is nothing at this address.");
    }
    if (answer === null) throw new ScimError(405, "This method is not supported here.");
    return answer;
  }

  return async (req, res) => {
    let answer: Answer;
    try {
      answer = await route(req);
    } catch (err) {
      if (!(err instanceof ScimError)) throw err;
      answer = errorAnswer(err);
    }
    req.resume();
    send(res, answer);
  };
}
