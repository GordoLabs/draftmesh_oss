// JSON request bodies and answers for the front's own token endpoints (/cli/token, /oauth/*).

import type * as http from "node:http";

/** How much of a refused body we read and discard before answering. */
const MAX_DRAIN_BYTES = 1024 * 1024;

/** Read and discard (up to MAX_DRAIN_BYTES of) a body we are refusing, so the client sees our answer. */
export function drain(req: http.IncomingMessage): Promise<void> {
  return new Promise((resolve) => {
    if (req.complete || req.readableEnded) {
      resolve();
      return;
    }
    let seen = 0;
    const done = (): void => {
      req.off("data", onData);
      req.off("end", done);
      req.off("error", done);
      req.off("close", done);
      resolve();
    };
    const onData = (chunk: Buffer): void => {
      seen += chunk.length;
      if (seen > MAX_DRAIN_BYTES) {
        req.pause();
        done();
      }
    };
    req.on("data", onData);
    req.on("end", done);
    req.on("error", done);
    req.on("close", done);
    req.resume();
  });
}

export function sendJsonText(req: http.IncomingMessage, res: http.ServerResponse, status: number, text: string): void {
  const body = Buffer.from(text, "utf8");
  const headers: Record<string, string> = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Length": String(body.length),
  };
  // A body we stopped reading part-way cannot share the connection with a next request.
  if (!req.complete) headers["Connection"] = "close";
  res.writeHead(status, headers);
  res.end(body);
}

export function sendJson(req: http.IncomingMessage, res: http.ServerResponse, status: number, value: unknown): void {
  sendJsonText(req, res, status, JSON.stringify(value));
}

export type JsonBodyResult = { ok: true; value: Record<string, unknown> } | { ok: false; status: 400 | 413 | 415 };
type RawBodyResult = { ok: true; text: string } | { ok: false; status: 400 | 413 };

/** `application/json`, ≤ `limit` bytes (declared and received), parsing to a JSON object. */
export async function readJsonObjectBody(req: http.IncomingMessage, limit: number): Promise<JsonBodyResult> {
  const rawType = req.headers["content-type"];
  const mediaType = (typeof rawType === "string" ? (rawType.split(";")[0] ?? "") : "").trim().toLowerCase();
  if (mediaType !== "application/json") {
    await drain(req);
    return { ok: false, status: 415 };
  }
  const declared = req.headers["content-length"];
  if (typeof declared === "string" && declared.trim() !== "") {
    const n = Number(declared);
    if (Number.isFinite(n) && n > limit) {
      await drain(req);
      return { ok: false, status: 413 };
    }
  }
  const raw = await new Promise<RawBodyResult>((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let overflow = false;
    let settled = false;
    const finish = (value: RawBodyResult): void => {
      if (settled) return;
      settled = true;
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("close", onClose);
      resolve(value);
    };
    const onData = (chunk: Buffer): void => {
      size += chunk.length;
      if (overflow) {
        if (size > limit + MAX_DRAIN_BYTES) {
          req.pause();
          finish({ ok: false, status: 413 });
        }
        return;
      }
      if (size > limit) {
        // Stop buffering but keep draining, so the client is still reading when we answer 413.
        overflow = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = (): void => {
      finish(overflow ? { ok: false, status: 413 } : { ok: true, text: Buffer.concat(chunks).toString("utf8") });
    };
    const onError = (): void => finish({ ok: false, status: 400 });
    const onClose = (): void => {
      if (!req.complete) finish({ ok: false, status: 400 });
    };
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("close", onClose);
    req.resume();
  });
  if (!raw.ok) return raw;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.text);
  } catch {
    return { ok: false, status: 400 };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false, status: 400 };
  return { ok: true, value: parsed as Record<string, unknown> };
}
