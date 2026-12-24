// The team-server recipe: docker-compose.yml runs the DraftMesh host plus Caddy for TLS, with no
// database service (SQLite and the folder store live on the draftmesh-data volume), and only Caddy
// publishes ports. Docker-free: the files are parsed as text/YAML. container.docker.test.ts runs
// `docker compose config` on the same file.
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { hostedIdentifierFindings, readRepoFile } from "../helpers/doc-claims.js";

interface Service {
  image?: string;
  ports?: unknown[];
  volumes?: string[];
  environment?: Record<string, string> | string[];
}
interface Compose {
  services: Record<string, Service>;
  volumes?: Record<string, unknown>;
}

const composeText = readRepoFile("docker-compose.yml");
const caddyfile = readRepoFile("Caddyfile");
const compose = parse(composeText) as Compose;

function env(service: Service): Record<string, string> {
  const e = service.environment ?? {};
  if (!Array.isArray(e)) return e;
  return Object.fromEntries(e.map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)]));
}

/** The container side of a `source:target[:mode]` volume entry, and its source. */
function mounts(service: Service): Array<{ source: string; target: string }> {
  return (service.volumes ?? []).map((v) => {
    const [source, target] = v.split(":");
    return { source: source!, target: target! };
  });
}

/** Host ports a `ports` entry publishes ("80:80", "443:443/udp", "127.0.0.1:80:80"). */
function publishedHostPorts(service: Service): string[] {
  return (service.ports ?? []).map((p) => {
    const parts = String(p).replace(/\/(tcp|udp)$/, "").split(":");
    return parts.length >= 2 ? parts[parts.length - 2]! : parts[0]!;
  });
}

describe("docker-compose.yml", () => {
  it("runs exactly the DraftMesh host and Caddy, and no database or object-store service", () => {
    expect(Object.keys(compose.services).sort()).toEqual(["caddy", "draftmesh"]);
    const forbidden = /postgres|mysql|maria|mongo|redis|minio/i;
    for (const [name, svc] of Object.entries(compose.services)) {
      expect(name).not.toMatch(forbidden);
      expect(svc.image ?? "").not.toMatch(forbidden);
    }
  });

  it("draftmesh: the published image, no ports, a named volume at /data, the https public origin", () => {
    const dm = compose.services.draftmesh!;
    expect(dm.image).toMatch(/^ghcr\.io\/gordolabs\/draftmesh_oss:/);
    expect(dm.ports).toBeUndefined();
    const data = mounts(dm).find((m) => m.target === "/data");
    expect(data).toBeDefined();
    // A named volume, not a host path.
    expect(data!.source).toMatch(/^[A-Za-z0-9][\w.-]*$/);
    expect(Object.keys(compose.volumes ?? {})).toContain(data!.source);
    expect(env(dm).DRAFTMESH_PUBLIC_ORIGIN).toMatch(/^https:\/\/\$\{DRAFTMESH_DOMAIN(:?\?[^}]*)?\}$/);
    // The provider follows from the non-loopback bind (builtin); compose does not override it.
    expect(env(dm).DRAFTMESH_AUTH_PROVIDER).toBeUndefined();
    // Behind Caddy every request shares Caddy's address: the sign-in limiters must key on the
    // client Caddy names in X-Forwarded-For, or one caller can lock any member out.
    expect(env(dm).DRAFTMESH_TRUSTED_PROXY).toBe("true");
  });

  it("caddy: publishes 80 and 443, mounts ./Caddyfile, pinned by digest", () => {
    const caddy = compose.services.caddy!;
    expect(caddy.image).toMatch(/^caddy:[\w.-]+@sha256:[0-9a-f]{64}$/);
    const ports = publishedHostPorts(caddy);
    expect(ports).toContain("80");
    expect(ports).toContain("443");
    expect(mounts(caddy).some((m) => m.source === "./Caddyfile" && m.target === "/etc/caddy/Caddyfile")).toBe(true);
    expect(env(caddy).DRAFTMESH_DOMAIN).toMatch(/^\$\{DRAFTMESH_DOMAIN/);
  });

  it("only Caddy publishes ports", () => {
    const publishing = Object.entries(compose.services)
      .filter(([, s]) => (s.ports ?? []).length > 0)
      .map(([n]) => n);
    expect(publishing).toEqual(["caddy"]);
  });
});

describe("Caddyfile", () => {
  it("serves DRAFTMESH_DOMAIN and proxies to the draftmesh service on 4400", () => {
    expect(caddyfile).toContain("{$DRAFTMESH_DOMAIN}");
    expect(caddyfile).toMatch(/^\s*reverse_proxy draftmesh:4400 \{$/m);
  });
});

describe("hosted identifiers", () => {
  it("names no hosted hostname or address in the compose file or the Caddyfile", () => {
    expect(hostedIdentifierFindings("docker-compose.yml", composeText)).toEqual([]);
    expect(hostedIdentifierFindings("Caddyfile", caddyfile)).toEqual([]);
  });
});
