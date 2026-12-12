import { describe, expect, it, vi } from "vitest";
import {
  answerReadJson,
  commitWriteJson,
  MAX_WRITE_JSON_BYTES,
  notifyJsonFileChanged,
  parseReadJsonRequest,
  parseWriteJsonRequest,
  prepareWriteJson,
  subscribeJsonFileChanged,
  writeJsonParseRefusal,
  type PreparedJsonWrite,
} from "../src/ui/json-data-bridge";
import type { DaemonRequest } from "../src/connection/connection-store";

const frameWindow = {} as Window;
const ev = (data: unknown, source: unknown = frameWindow) =>
  ({ data, source }) as unknown as Pick<MessageEvent, "data" | "source">;

/** A non-ok Response whose body is a real daemon error envelope. The mappings
 * under test key off `code`, so the body must satisfy contracts'
 * `isErrorEnvelope` (known code AND known action) — a hand-rolled `{code}`
 * would prove nothing about the production path. */
const errorEnvelope = (code: string, action: string) =>
  ({
    ok: false,
    json: async () => ({ code, action, message: "nope", retryable: false }),
  }) as unknown as Response;

describe("parseReadJsonRequest", () => {
  it("accepts a well-formed request from the expected source", () => {
    expect(
      parseReadJsonRequest(ev({ dm: "read-json", id: "r1", path: "data.json" }), frameWindow)
    ).toEqual({ dm: "read-json", id: "r1", path: "data.json" });
  });
  it("rejects wrong source, wrong dm, missing/oversized fields", () => {
    expect(
      parseReadJsonRequest(ev({ dm: "read-json", id: "r1", path: "d.json" }, {}), frameWindow)
    ).toBeNull();
    expect(parseReadJsonRequest(ev({ dm: "selection" }), frameWindow)).toBeNull();
    expect(parseReadJsonRequest(ev({ dm: "read-json", id: "", path: "d.json" }), frameWindow)).toBeNull();
    expect(
      parseReadJsonRequest(ev({ dm: "read-json", id: "x".repeat(65), path: "d.json" }), frameWindow)
    ).toBeNull();
    expect(
      parseReadJsonRequest(ev({ dm: "read-json", id: "r1", path: "x".repeat(513) }), frameWindow)
    ).toBeNull();
    expect(parseReadJsonRequest(ev({ dm: "read-json", id: "r1" }), frameWindow)).toBeNull();
    expect(parseReadJsonRequest(ev(null), frameWindow)).toBeNull();
    expect(parseReadJsonRequest(ev({ dm: "read-json", id: "r1", path: "d.json" }), null)).toBeNull();
  });
});

describe("answerReadJson", () => {
  const msg = { dm: "read-json", id: "r1", path: "data.json" } as const;
  const okResponse = (content: string) =>
    ({ ok: true, json: async () => ({ content, versionId: "v1" }) }) as unknown as Response;

  it("returns parsed data for a valid json doc", async () => {
    const request = vi.fn(async () => okResponse('{"a": 1}')) as unknown as DaemonRequest;
    const result = await answerReadJson(request, "ws1", msg);
    expect(result).toEqual({ dm: "read-json-result", id: "r1", ok: true, data: { a: 1 } });
    // no-store: a dashboard re-reading right after a json-changed event must
    // see the write that caused the event, not an HTTP-cached copy (see the
    // DaemonRequest cache note in connection-store.ts).
    expect(request).toHaveBeenCalledWith("/v1/workspaces/ws1/docs/data.json", {
      method: "GET",
      cache: "no-store",
    });
  });

  // Issue #1494: a JSON document stored under a name git reads as `.git`
  // behind an invisible code point predates the rule that refuses it; the
  // host still reads it, so a dashboard can. Writing it stays refused
  // (prepareWriteJson below), and the plain spellings never read.
  it("reads a document stored under a name #1494 refuses, never a plain .git one (#1494)", async () => {
    const request = vi.fn(async () => okResponse('{"kept": true}')) as unknown as DaemonRequest;
    const kept = await answerReadJson(request, "ws1", { ...msg, path: "\u200C.git/data.json" });
    expect(kept).toEqual({ dm: "read-json-result", id: "r1", ok: true, data: { kept: true } });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith("/v1/workspaces/ws1/docs/%E2%80%8C.git/data.json", {
      method: "GET",
      cache: "no-store",
    });
    for (const path of [".git/data.json", "git~1/data.json"]) {
      expect(await answerReadJson(request, "ws1", { ...msg, path }), path).toEqual({
        dm: "read-json-result",
        id: "r1",
        ok: false,
        error: "unsupported_path",
      });
    }
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("refuses non-json and unsafe paths without any request", async () => {
    const request = vi.fn(async () => okResponse("{}")) as unknown as DaemonRequest;
    for (const path of ["notes.md", "doc.html", "../escape.json", "a//b.json"]) {
      const result = await answerReadJson(request, "ws1", { ...msg, path });
      expect(result).toEqual({
        dm: "read-json-result",
        id: "r1",
        ok: false,
        error: "unsupported_path",
      });
    }
    expect(request).not.toHaveBeenCalled();
  });

  it("refuses a lone-surrogate path as not_found instead of throwing", async () => {
    // Symmetric with prepareWriteJson: isSafeRelativePath accepts an unpaired
    // surrogate but encodeURIComponent throws URIError on it, and an escaping
    // throw would strand the frame's read promise forever.
    const request = vi.fn(async () => okResponse("{}")) as unknown as DaemonRequest;
    await expect(
      answerReadJson(request, "ws1", { ...msg, path: "a\ud800b.json" })
    ).resolves.toEqual({ dm: "read-json-result", id: "r1", ok: false, error: "not_found" });
    expect(request).not.toHaveBeenCalled();
  });

  it("maps read failures to not_found and unparseable content to invalid_json", async () => {
    const failing = vi.fn(async () => ({ ok: false }) as unknown as Response) as unknown as DaemonRequest;
    expect(await answerReadJson(failing, "ws1", msg)).toEqual({
      dm: "read-json-result",
      id: "r1",
      ok: false,
      error: "not_found",
    });
    const broken = vi.fn(async () => okResponse("{broken")) as unknown as DaemonRequest;
    expect(await answerReadJson(broken, "ws1", msg)).toEqual({
      dm: "read-json-result",
      id: "r1",
      ok: false,
      error: "invalid_json",
    });
    const throwing = vi.fn(async () => {
      throw new Error("net");
    }) as unknown as DaemonRequest;
    expect(await answerReadJson(throwing, "ws1", msg)).toEqual({
      dm: "read-json-result",
      id: "r1",
      ok: false,
      error: "not_found",
    });
  });
});

describe("parseWriteJsonRequest", () => {
  it("accepts a well-formed request from the expected source", () => {
    expect(
      parseWriteJsonRequest(
        ev({ dm: "write-json", id: "w1", path: "data.json", data: { a: 1 } }),
        frameWindow
      )
    ).toEqual({ dm: "write-json", id: "w1", path: "data.json", data: { a: 1 } });
  });

  it("rejects wrong source, wrong dm, missing/oversized fields and a missing data key", () => {
    const good = { dm: "write-json", id: "w1", path: "d.json", data: 1 };
    expect(parseWriteJsonRequest(ev(good, {}), frameWindow)).toBeNull();
    expect(parseWriteJsonRequest(ev(good), null)).toBeNull();
    expect(parseWriteJsonRequest(ev({ ...good, dm: "read-json" }), frameWindow)).toBeNull();
    expect(parseWriteJsonRequest(ev({ ...good, id: "" }), frameWindow)).toBeNull();
    expect(parseWriteJsonRequest(ev({ ...good, id: undefined }), frameWindow)).toBeNull();
    expect(parseWriteJsonRequest(ev({ ...good, id: "x".repeat(65) }), frameWindow)).toBeNull();
    expect(parseWriteJsonRequest(ev({ ...good, path: "" }), frameWindow)).toBeNull();
    expect(parseWriteJsonRequest(ev({ ...good, path: undefined }), frameWindow)).toBeNull();
    expect(parseWriteJsonRequest(ev({ ...good, path: "x".repeat(513) }), frameWindow)).toBeNull();
    // an absent `data` key is a malformed ask; a present one holding a falsy
    // value is a legitimate write (see below).
    expect(
      parseWriteJsonRequest(ev({ dm: "write-json", id: "w1", path: "d.json" }), frameWindow)
    ).toBeNull();
    expect(parseWriteJsonRequest(ev(null), frameWindow)).toBeNull();
  });

  it("accepts falsy payloads — null, false and 0 are data, not absence", () => {
    for (const data of [null, false, 0] as const) {
      expect(
        parseWriteJsonRequest(ev({ dm: "write-json", id: "w1", path: "d.json", data }), frameWindow)
      ).toEqual({ dm: "write-json", id: "w1", path: "d.json", data });
    }
  });

  it("accepts a boundary-length id and path", () => {
    const id = "x".repeat(64);
    const path = `${"a".repeat(507)}.json`; // 512 chars
    expect(
      parseWriteJsonRequest(ev({ dm: "write-json", id, path, data: {} }), frameWindow)
    ).toEqual({ dm: "write-json", id, path, data: {} });
  });
});

describe("writeJsonParseRefusal", () => {
  // The counterpart to parseWriteJsonRequest's rejections: a write-json the
  // parser refused, but whose correlation id is usable, must still be ANSWERED.
  // Dropping it silently strands the frame's promise in a live, healthy frame.
  it("answers unsupported_path for an over-long or non-string path", () => {
    expect(
      writeJsonParseRefusal(
        ev({ dm: "write-json", id: "w1", path: "x".repeat(513), data: { a: 1 } }),
        frameWindow
      )
    ).toEqual({ dm: "write-json-result", id: "w1", ok: false, error: "unsupported_path" });
    for (const path of ["", undefined, 42, null]) {
      expect(
        writeJsonParseRefusal(ev({ dm: "write-json", id: "w1", path, data: 1 }), frameWindow)
      ).toEqual({ dm: "write-json-result", id: "w1", ok: false, error: "unsupported_path" });
    }
  });

  it("answers invalid_data for a missing data key", () => {
    expect(
      writeJsonParseRefusal(ev({ dm: "write-json", id: "w2", path: "d.json" }), frameWindow)
    ).toEqual({ dm: "write-json-result", id: "w2", ok: false, error: "invalid_data" });
  });

  it("stays silent when the id itself is unusable — nothing to correlate to", () => {
    for (const id of ["", undefined, "x".repeat(65), 7]) {
      expect(
        writeJsonParseRefusal(
          ev({ dm: "write-json", id, path: "x".repeat(513), data: 1 }),
          frameWindow
        )
      ).toBeNull();
    }
  });

  it("stays silent for anything that is not a sourced write-json", () => {
    const bad = { dm: "write-json", id: "w3", path: "x".repeat(513), data: 1 };
    expect(writeJsonParseRefusal(ev(bad, {}), frameWindow)).toBeNull();
    expect(writeJsonParseRefusal(ev(bad), null)).toBeNull();
    expect(writeJsonParseRefusal(ev({ ...bad, dm: "read-json" }), frameWindow)).toBeNull();
    expect(writeJsonParseRefusal(ev(null), frameWindow)).toBeNull();
    expect(writeJsonParseRefusal(ev("write-json"), frameWindow)).toBeNull();
  });

  it("stays silent for a shape-valid message — that one is parse's to handle", () => {
    // Refusing here would answer an error to an ask the parser accepts, so the
    // caller must see null and fall through to parseWriteJsonRequest's hit.
    const good = { dm: "write-json", id: "w4", path: "d.json", data: { a: 1 } };
    expect(writeJsonParseRefusal(ev(good), frameWindow)).toBeNull();
    expect(parseWriteJsonRequest(ev(good), frameWindow)).not.toBeNull();
    // …including one whose `data` is present but falsy.
    expect(
      writeJsonParseRefusal(ev({ ...good, data: null }), frameWindow)
    ).toBeNull();
  });
});

describe("prepareWriteJson", () => {
  const msg = (over: Partial<{ id: string; path: string; data: unknown }> = {}) =>
    ({ dm: "write-json", id: "w1", path: "data.json", data: { a: 1 }, ...over }) as const;
  const okGet = (content: string, versionId: unknown = "v1") =>
    ({ ok: true, json: async () => ({ content, versionId }) }) as unknown as Response;
  const refused = (error: string) => ({
    kind: "refused",
    result: { dm: "write-json-result", id: "w1", ok: false, error },
  });

  it("refuses unsafe and non-json paths without touching the daemon", async () => {
    const request = vi.fn(async () => okGet("{}")) as unknown as DaemonRequest;
    // `\u200C.git/x.json` is readable (#1494) but never written.
    for (const path of ["../x.json", "/abs/x.json", "a//b.json", "notes.md", "page.html", "data", "\u200C.git/x.json"]) {
      expect(await prepareWriteJson(request, "ws1", msg({ path }))).toEqual(
        refused("unsupported_path")
      );
    }
    expect(request).not.toHaveBeenCalled();
  });

  it("refuses a path carrying control or bidi-format characters", async () => {
    const request = vi.fn(async () => okGet("{}")) as unknown as DaemonRequest;
    // Each of these passes isSafeRelativePath and is a .json — so the refusal
    // can only be coming from the display-safety gate. The dialog naming the
    // target truthfully IS the authorization: a path that renders as something
    // other than what would be written is refused, never sanitized for display.
    for (const path of [
      "da\u202eta.json", // RTL override
      "da\u202bta.json", // RTL embedding
      "da\u2066ta.json", // first strong isolate
      "da\u200fta.json", // RTL mark
      "da\u0007ta.json", // C0 control
      "da\u0085ta.json", // C1 control
    ]) {
      expect(await prepareWriteJson(request, "ws1", msg({ path }))).toEqual(
        refused("unsupported_path")
      );
    }
    expect(request).not.toHaveBeenCalled();
  });

  it("refuses a lone-surrogate path as not_found instead of throwing", async () => {
    // isSafeRelativePath accepts it and it ends in .json, but encodeURIComponent
    // throws URIError on an unpaired surrogate. That throw is caught around the
    // encode itself — an escape here would strand the caller's busy latch for
    // the frame's whole life.
    const request = vi.fn(async () => okGet("{}")) as unknown as DaemonRequest;
    await expect(
      prepareWriteJson(request, "ws1", msg({ path: "a\ud800b.json" }))
    ).resolves.toEqual(refused("not_found"));
    // The throw happened before any daemon traffic — proof the catch sits at
    // the encode, not somewhere downstream of the request.
    expect(request).not.toHaveBeenCalled();
  });

  it("refuses values that do not serialize, before any UI or request", async () => {
    const request = vi.fn(async () => okGet("{}")) as unknown as DaemonRequest;
    const cyclic: Record<string, unknown> = {};
    cyclic["self"] = cyclic;
    expect(await prepareWriteJson(request, "ws1", msg({ data: cyclic }))).toEqual(
      refused("invalid_data")
    );
    expect(await prepareWriteJson(request, "ws1", msg({ data: undefined }))).toEqual(
      refused("invalid_data")
    );
    expect(request).not.toHaveBeenCalled();
  });

  it("serializes a null payload — only undefined is unserializable", async () => {
    // The gate is `typeof stringify(...) !== "string"`, not falsiness:
    // JSON.stringify(null) === "null" is a legitimate write.
    const request = vi.fn(async () => okGet("{}", "v1")) as unknown as DaemonRequest;
    expect(await prepareWriteJson(request, "ws1", msg({ data: null }))).toEqual({
      kind: "prepared",
      prepared: {
        path: "data.json",
        newContent: "null\n",
        currentContent: "{}",
        baseVersionId: "v1",
      },
    });
  });

  it("refuses a payload just over the byte cap", async () => {
    // Pinned: the cap is 1 MiB, matching the daemon's own default document cap
    // so an oversized ask fails BEFORE a confirm dialog appears rather than
    // 413ing after the user approved. Raising it needs the daemon raised too.
    expect(MAX_WRITE_JSON_BYTES).toBe(1024 * 1024);
    const request = vi.fn(async () => okGet("{}")) as unknown as DaemonRequest;
    // A single long string: quotes + newline already put it over the cap.
    const data = "x".repeat(MAX_WRITE_JSON_BYTES);
    expect(await prepareWriteJson(request, "ws1", msg({ data }))).toEqual(refused("too_large"));
    expect(request).not.toHaveBeenCalled();
  });

  it("maps a failed, non-ok, malformed or version-less read to not_found", async () => {
    const throwing = vi.fn(async () => {
      throw new Error("net");
    }) as unknown as DaemonRequest;
    expect(await prepareWriteJson(throwing, "ws1", msg())).toEqual(refused("not_found"));

    const notOk = vi.fn(async () => ({ ok: false }) as unknown as Response) as unknown as DaemonRequest;
    expect(await prepareWriteJson(notOk, "ws1", msg())).toEqual(refused("not_found"));

    const badBody = vi.fn(async () =>
      ({
        ok: true,
        json: async () => {
          throw new Error("not json");
        },
      }) as unknown as Response
    ) as unknown as DaemonRequest;
    expect(await prepareWriteJson(badBody, "ws1", msg())).toEqual(refused("not_found"));

    const noContent = vi.fn(async () =>
      ({ ok: true, json: async () => ({ versionId: "v1" }) }) as unknown as Response
    ) as unknown as DaemonRequest;
    expect(await prepareWriteJson(noContent, "ws1", msg())).toEqual(refused("not_found"));

    const noVersion = vi.fn(async () =>
      ({ ok: true, json: async () => ({ content: "{}" }) }) as unknown as Response
    ) as unknown as DaemonRequest;
    expect(await prepareWriteJson(noVersion, "ws1", msg())).toEqual(refused("not_found"));

    const emptyVersion = vi.fn(async () => okGet("{}", "")) as unknown as DaemonRequest;
    expect(await prepareWriteJson(emptyVersion, "ws1", msg())).toEqual(refused("not_found"));
  });

  it("maps a payload_too_large read to too_large, not not_found", async () => {
    // A target bigger than the daemon's read cap is a real, PRESENT file:
    // "not_found" would be a lie the document's author cannot act on.
    const tooBig = vi.fn(async () =>
      errorEnvelope("payload_too_large", "too_large")
    ) as unknown as DaemonRequest;
    expect(await prepareWriteJson(tooBig, "ws1", msg())).toEqual(refused("too_large"));

    // Any other non-ok envelope stays not_found — only the size code diverts.
    const forbidden = vi.fn(async () =>
      errorEnvelope("forbidden", "forbidden")
    ) as unknown as DaemonRequest;
    expect(await prepareWriteJson(forbidden, "ws1", msg())).toEqual(refused("not_found"));
  });

  it("prepares the exact bytes, the current content and the staleness base", async () => {
    const request = vi.fn(async () => okGet('{"a":0}\n', "v7")) as unknown as DaemonRequest;
    const result = await prepareWriteJson(
      request,
      "ws 1",
      msg({ path: "data/site config.json", data: { a: 1, b: [true, null] } })
    );
    expect(result).toEqual({
      kind: "prepared",
      prepared: {
        path: "data/site config.json",
        // one normal form: 2-space indent plus a trailing newline
        newContent: '{\n  "a": 1,\n  "b": [\n    true,\n    null\n  ]\n}\n',
        currentContent: '{"a":0}\n',
        baseVersionId: "v7",
      },
    });
    // no-store: the base the PUT will carry must be current, not an HTTP cache.
    expect(request).toHaveBeenCalledWith("/v1/workspaces/ws%201/docs/data/site%20config.json", {
      method: "GET",
      cache: "no-store",
    });
  });
});

describe("commitWriteJson", () => {
  const prepared: PreparedJsonWrite = {
    path: "data.json",
    newContent: '{\n  "a": 1\n}\n',
    currentContent: "{}\n",
    baseVersionId: "v1",
  };
  const envelope = (code: string, action: string) =>
    ({
      ok: false,
      json: async () => ({ code, action, message: "nope", retryable: false }),
    }) as unknown as Response;

  it("PUTs exactly the content and base, and reports ok on success", async () => {
    const request = vi.fn(async () => ({ ok: true }) as unknown as Response) as unknown as DaemonRequest;
    expect(await commitWriteJson(request, "ws1", "w1", prepared)).toEqual({
      dm: "write-json-result",
      id: "w1",
      ok: true,
    });
    expect(request).toHaveBeenCalledWith("/v1/workspaces/ws1/docs/data.json", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: prepared.newContent, baseVersionId: "v1" }),
    });
    const body = JSON.parse(
      (vi.mocked(request).mock.calls[0]?.[1] as { body: string }).body
    ) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["baseVersionId", "content"]);
  });

  it("maps 412 to conflict and 413 to too_large", async () => {
    const stale = vi.fn(async () =>
      envelope("precondition_failed", "repull_reapply")
    ) as unknown as DaemonRequest;
    expect(await commitWriteJson(stale, "ws1", "w1", prepared)).toEqual({
      dm: "write-json-result",
      id: "w1",
      ok: false,
      error: "conflict",
    });
    const tooBig = vi.fn(async () =>
      envelope("payload_too_large", "too_large")
    ) as unknown as DaemonRequest;
    expect(await commitWriteJson(tooBig, "ws1", "w1", prepared)).toEqual({
      dm: "write-json-result",
      id: "w1",
      ok: false,
      error: "too_large",
    });
  });

  it("maps every other envelope, unreadable body and transport failure to save_failed", async () => {
    const failure = { dm: "write-json-result", id: "w1", ok: false, error: "save_failed" };
    const other = vi.fn(async () => envelope("forbidden", "forbidden")) as unknown as DaemonRequest;
    expect(await commitWriteJson(other, "ws1", "w1", prepared)).toEqual(failure);

    const unreadable = vi.fn(async () =>
      ({
        ok: false,
        json: async () => {
          throw new Error("html error page");
        },
      }) as unknown as Response
    ) as unknown as DaemonRequest;
    expect(await commitWriteJson(unreadable, "ws1", "w1", prepared)).toEqual(failure);

    const throwing = vi.fn(async () => {
      throw new Error("net");
    }) as unknown as DaemonRequest;
    expect(await commitWriteJson(throwing, "ws1", "w1", prepared)).toEqual(failure);
  });
});

describe("json change bus", () => {
  it("notifies subscribers for .json paths only, and unsubscribes", () => {
    const seen: Array<[string, string]> = [];
    const unsub = subscribeJsonFileChanged((ws, path) => seen.push([ws, path]));
    notifyJsonFileChanged("ws1", "data.json");
    notifyJsonFileChanged("ws1", "notes.md");
    expect(seen).toEqual([["ws1", "data.json"]]);
    unsub();
    notifyJsonFileChanged("ws1", "data.json");
    expect(seen).toHaveLength(1);
  });
});
