import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PostgreSqlContainer } from "@testcontainers/postgresql";

const POSTGRES_IMAGE = "pgvector/pgvector:0.8.6-pg16-bookworm";

export interface TlsPostgres {
  connectionString: string;
  caPath: string;
  wrongCaPath: string;
  malformedCaPath: string;
  stop: () => Promise<void>;
}

function openssl(...args: string[]): void {
  execFileSync("openssl", args, { stdio: "pipe" });
}

/**
 * Starts a real Postgres whose server certificate is signed by a private test
 * CA and is valid only for `localhost`. The returned URL uses that hostname;
 * changing it to 127.0.0.1 is therefore a real verify-full hostname failure.
 */
export async function startTlsPostgres(): Promise<TlsPostgres> {
  const dir = mkdtempSync(join(tmpdir(), "draftmesh-tls-postgres-"));
  const caKey = join(dir, "ca.key");
  const caPath = join(dir, "ca.crt");
  const serverKey = join(dir, "server.key");
  const serverCsr = join(dir, "server.csr");
  const serverCert = join(dir, "server.crt");
  const wrongCaKey = join(dir, "wrong-ca.key");
  const wrongCaPath = join(dir, "wrong-ca.crt");
  const malformedCaPath = join(dir, "malformed-ca.crt");

  try {
    openssl(
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      caKey,
      "-out",
      caPath,
      "-days",
      "1",
      "-subj",
      "/CN=DraftMesh TLS Test CA",
    );
    openssl(
      "req",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      serverKey,
      "-out",
      serverCsr,
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=DNS:localhost",
    );
    openssl(
      "x509",
      "-req",
      "-in",
      serverCsr,
      "-CA",
      caPath,
      "-CAkey",
      caKey,
      "-CAcreateserial",
      "-out",
      serverCert,
      "-days",
      "1",
      "-copy_extensions",
      "copyall",
    );
    openssl(
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      wrongCaKey,
      "-out",
      wrongCaPath,
      "-days",
      "1",
      "-subj",
      "/CN=Untrusted DraftMesh Test CA",
    );
    writeFileSync(malformedCaPath, "this is not a PEM certificate\n");

    const entrypoint = `#!/bin/bash
set -euo pipefail
chown postgres:postgres /certs/server.key /certs/server.crt
chmod 600 /certs/server.key
exec docker-entrypoint.sh "$@"
`;
    const container = await new PostgreSqlContainer(POSTGRES_IMAGE)
      .withCopyContentToContainer([
        { content: readFileSync(serverKey), target: "/certs/server.key", mode: 0o600 },
        { content: readFileSync(serverCert), target: "/certs/server.crt", mode: 0o644 },
        { content: entrypoint, target: "/usr/local/bin/draftmesh-tls-entrypoint", mode: 0o755 },
      ])
      .withEntrypoint(["/usr/local/bin/draftmesh-tls-entrypoint"])
      .withCommand([
        "postgres",
        "-c",
        "ssl=on",
        "-c",
        "ssl_cert_file=/certs/server.crt",
        "-c",
        "ssl_key_file=/certs/server.key",
      ])
      .start();

    const url = new URL(container.getConnectionUri());
    url.hostname = "localhost";
    return {
      connectionString: url.toString(),
      caPath,
      wrongCaPath,
      malformedCaPath,
      stop: async () => {
        try {
          await container.stop();
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
    };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}
