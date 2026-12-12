// Shared fixtures for the document-delete suites (issue #1648): a
// `DaemonRequest` over `mswFetch`, error envelopes built from contracts, and a
// recorder for the calls a test means to assert on.

import { classifyError, syncMessage, type SyncErrorCode } from "@draftmesh/contracts";
import type { RequestHandler } from "msw";
import type { DaemonRequest } from "../src/connection/connection-store";
import { mswFetch } from "./msw-fetch";

export const ORIGIN = "http://127.0.0.1:4545";

export interface RecordedCall {
  method: string;
  /** Path and query, as sent. */
  url: string;
  /** The request body, when it was a string. */
  body?: string;
}

/** A DaemonRequest answered by `handlers`, recording every call it carries. */
export function requestOver(...handlers: RequestHandler[]): { request: DaemonRequest; calls: RecordedCall[] } {
  const fetchFn = mswFetch(...handlers);
  const calls: RecordedCall[] = [];
  const request: DaemonRequest = async (path, init) => {
    calls.push({
      method: init?.method ?? "GET",
      url: path,
      ...(typeof init?.body === "string" ? { body: init.body } : {}),
    });
    return fetchFn(`${ORIGIN}${path}`, init as RequestInit | undefined);
  };
  return { request, calls };
}

/** An error envelope with the contract's own action, message and status. */
export function envelopeResponse(
  code: SyncErrorCode,
  status: number,
  extra: Record<string, unknown> = {}
): Response {
  const policy = classifyError(code);
  return new Response(
    JSON.stringify({
      code,
      action: policy.action,
      message: syncMessage(policy.action),
      retryable: policy.retryable,
      ...extra,
    }),
    { status, headers: { "Content-Type": "application/json" } }
  );
}

export function json(body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

/** A document read body, optionally carrying the host's delete fact. */
export function docRead(over: { versionId?: string; markers?: unknown[]; deleteAllowed?: boolean; content?: string } = {}): Response {
  return json(
    {
      path: "plan.md",
      content: over.content ?? "# Plan\n",
      markers: over.markers ?? [],
      degradedCount: 0,
      duplicateIdCount: 0,
      versionId: over.versionId ?? "v-base",
      contentHash: "sha256:x",
    },
    over.deleteAllowed === true ? { "x-dm-delete-allowed": "1" } : {}
  );
}

export function deletedItem(over: Partial<{
  path: string;
  kind: "document" | "image";
  deletedAt: string;
  name: string;
}> = {}): Record<string, unknown> {
  return {
    path: over.path ?? "specs/old.md",
    kind: over.kind ?? "document",
    deletedAt: over.deletedAt ?? "2026-11-19T12:00:00.000Z",
    deletedBy: { name: over.name ?? "Dana Whitfield", principalKind: "user" },
    deleteVersionId: "v-del",
    lastVersionId: "v-last",
    bytes: 12,
  };
}
