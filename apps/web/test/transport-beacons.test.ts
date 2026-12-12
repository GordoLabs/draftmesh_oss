import { describe, it, expect } from "vitest";
import { withTransportBeacons } from "../src/connection/transport-beacons";
import type { DaemonRequest } from "../src/connection/connection-store";
import type { Telemetry, TelemetryTags, WebTelemetryEvent } from "../src/connection/telemetry";

function recorder(): Telemetry & {
  events: Array<{ event: WebTelemetryEvent; tags?: TelemetryTags }>;
} {
  const events: Array<{ event: WebTelemetryEvent; tags?: TelemetryTags }> = [];
  return {
    events,
    emit(event, tags) {
      events.push({ event, ...(tags !== undefined ? { tags: tags as TelemetryTags } : {}) });
    },
  };
}

/** An AbortError shaped the way fetch rejects on an aborted signal. */
function abortError(): Error {
  const err = new Error("The operation was aborted.");
  err.name = "AbortError";
  return err;
}

describe("withTransportBeacons", () => {
  it("beacons `aborted` and propagates the ORIGINAL rejection", async () => {
    const telemetry = recorder();
    const thrown = abortError();
    const inner: DaemonRequest = () => Promise.reject(thrown);
    const wrapped = withTransportBeacons(inner, telemetry);

    const controller = new AbortController();
    controller.abort();

    await expect(
      wrapped("/v1/workspaces/01ARZ3NDEKTSV4RRFFQ69G5FAV/docs/secret.md", {
        signal: controller.signal,
      })
    ).rejects.toBe(thrown);

    expect(telemetry.events).toHaveLength(1);
    const [beacon] = telemetry.events;
    expect(beacon?.event).toBe("web.transport.failure");
    expect(beacon?.tags?.["kind"]).toBe("aborted");
    // Route TEMPLATE: the ULID is masked and the document path is truncated.
    expect(beacon?.tags?.["route"]).toBe("/v1/workspaces/{ws}/docs/*");
    expect(beacon?.tags?.["route"]).not.toContain("secret.md");
    expect(typeof beacon?.tags?.["elapsedMs"]).toBe("number");
    // No response ever arrived, so there is no id to carry.
    expect(beacon?.tags?.["requestId"]).toBeUndefined();
  });

  it("classifies an abort from the error name when no signal was passed", async () => {
    const telemetry = recorder();
    const inner: DaemonRequest = () => Promise.reject(abortError());
    const wrapped = withTransportBeacons(inner, telemetry);

    await expect(wrapped("/v1/workspaces")).rejects.toThrow();
    expect(telemetry.events[0]?.tags?.["kind"]).toBe("aborted");
  });

  it("beacons `refused` for a plain network rejection", async () => {
    const telemetry = recorder();
    const thrown = new TypeError("Failed to fetch");
    const inner: DaemonRequest = () => Promise.reject(thrown);
    const wrapped = withTransportBeacons(inner, telemetry);

    await expect(wrapped("/v1/identity")).rejects.toBe(thrown);

    expect(telemetry.events).toHaveLength(1);
    expect(telemetry.events[0]?.tags?.["kind"]).toBe("refused");
    expect(telemetry.events[0]?.tags?.["route"]).toBe("/v1/identity");
  });

  it("beacons `http-5xx` with the x-request-id echo, and leaves the body readable", async () => {
    const telemetry = recorder();
    const inner: DaemonRequest = () =>
      Promise.resolve(
        new Response(JSON.stringify({ code: "server_error" }), {
          status: 503,
          headers: { "x-request-id": "01J0000000000000000000000A" },
        })
      );
    const wrapped = withTransportBeacons(inner, telemetry);

    const res = await wrapped("/v1/workspaces/01ARZ3NDEKTSV4RRFFQ69G5FAV/history");
    expect(res.status).toBe(503);

    expect(telemetry.events).toHaveLength(1);
    expect(telemetry.events[0]?.tags?.["kind"]).toBe("http-5xx");
    expect(telemetry.events[0]?.tags?.["requestId"]).toBe("01J0000000000000000000000A");

    // The wrapper must never consume or clone the body.
    await expect(res.json()).resolves.toEqual({ code: "server_error" });
  });

  it("emits nothing on success or on a 4xx answer", async () => {
    const telemetry = recorder();
    let status = 200;
    const inner: DaemonRequest = () => Promise.resolve(new Response("hi", { status }));
    const wrapped = withTransportBeacons(inner, telemetry);

    const ok = await wrapped("/v1/workspaces");
    expect(await ok.text()).toBe("hi");

    status = 404;
    await wrapped("/v1/workspaces");
    status = 409;
    await wrapped("/v1/workspaces");

    // A 4xx is an ANSWER the calling store classifies — not a transport failure.
    expect(telemetry.events).toEqual([]);
  });

  it("never beacons about the beacon endpoint itself (no recursion)", async () => {
    const telemetry = recorder();
    const inner: DaemonRequest = () => Promise.reject(new TypeError("Failed to fetch"));
    const wrapped = withTransportBeacons(inner, telemetry);

    await expect(
      wrapped("/v1/diagnostics/events", { method: "POST", body: "{}" })
    ).rejects.toThrow();

    expect(telemetry.events).toEqual([]);
  });

  it("strips a query string out of the route tag", async () => {
    const telemetry = recorder();
    const inner: DaemonRequest = () => Promise.reject(new TypeError("nope"));
    const wrapped = withTransportBeacons(inner, telemetry);

    await expect(
      wrapped("/v1/workspaces/01ARZ3NDEKTSV4RRFFQ69G5FAV/markers?q=confidential")
    ).rejects.toThrow();

    const route = telemetry.events[0]?.tags?.["route"];
    expect(route).toBe("/v1/workspaces/{ws}/markers");
    expect(String(route)).not.toContain("confidential");
  });

  it("is transparent when a throwing exporter is wired", async () => {
    const hostile: Telemetry = {
      emit() {
        throw new Error("exporter is broken");
      },
    };
    const thrown = new TypeError("Failed to fetch");
    const wrapped = withTransportBeacons(() => Promise.reject(thrown), hostile);

    // The exporter's throw must not replace the transport error.
    await expect(wrapped("/v1/workspaces")).rejects.toBe(thrown);
  });

  it("passes init through to the inner request unchanged", async () => {
    const seen: Array<{ path: string; init: unknown }> = [];
    const inner: DaemonRequest = (path, init) => {
      seen.push({ path, init });
      return Promise.resolve(new Response("", { status: 200 }));
    };
    const wrapped = withTransportBeacons(inner, recorder());

    await wrapped("/v1/identity", { method: "PUT", body: "{}", cache: "no-store" });

    expect(seen).toHaveLength(1);
    expect(seen[0]?.path).toBe("/v1/identity");
    expect(seen[0]?.init).toMatchObject({ method: "PUT", body: "{}", cache: "no-store" });
  });
});
