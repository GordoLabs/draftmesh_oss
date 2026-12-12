import { isErrorEnvelope } from "@draftmesh/contracts";
import type { DaemonRequest } from "../connection/connection-store";

export type InstanceResult<T> = { ok: true; value: T } | { ok: false; status: number; code: string | null; text: string };

export type RequestInitOf = NonNullable<Parameters<DaemonRequest>[1]>;

const UNREACHABLE = "Couldn't reach DraftMesh.";

/**
 * The envelope's `code`, `message` and string `detail`, or null for any other
 * body. The contracts guard comes first; the structural check behind it keeps
 * a well-formed `{code, message}` body readable when its code is one this
 * build of the contracts does not list.
 */
function envelopeOf(body: unknown): { code: string; message: string; detail: string | null } | null {
  if (body === null || typeof body !== "object") return null;
  const v = body as Record<string, unknown>;
  if (!isErrorEnvelope(body) && !(typeof v["code"] === "string" && typeof v["message"] === "string")) return null;
  const detail = typeof v["detail"] === "string" && v["detail"] !== "" ? v["detail"] : null;
  return { code: v["code"] as string, message: v["message"] as string, detail };
}

/**
 * Runs the request and parses JSON. Never throws. On a non-2xx answer, `text`
 * = detail || message || "<what> failed (<status>)."; a network error or an
 * abort gives status 0 and "Couldn't reach DraftMesh."
 */
export async function instanceCall<T>(
  request: DaemonRequest,
  path: string,
  init: RequestInitOf | undefined,
  what: string,
  parse: (body: unknown) => T | null,
): Promise<InstanceResult<T>> {
  let res: Response;
  try {
    res = await request(path, init);
  } catch {
    return { ok: false, status: 0, code: null, text: UNREACHABLE };
  }
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (!res.ok) {
    const env = envelopeOf(body);
    if (env !== null) {
      const text = env.detail ?? (env.message !== "" ? env.message : `${what} failed (${res.status}).`);
      return { ok: false, status: res.status, code: env.code, text };
    }
    return { ok: false, status: res.status, code: null, text: `${what} failed (${res.status}).` };
  }
  let value: T | null;
  try {
    value = parse(body);
  } catch {
    value = null;
  }
  if (value === null) return { ok: false, status: res.status, code: null, text: `${what} failed: unexpected answer.` };
  return { ok: true, value };
}
