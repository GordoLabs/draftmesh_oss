// The `email` block of draftmesh.config.yml and its DRAFTMESH_EMAIL_* overrides → EmailConfig.
//
// Security: no error thrown here contains the password, and a password is never sent in plain text to
// another computer (security none with a password is refused unless the host is loopback).

import { ConfigError, type EmailConfig } from "./types.js";

export const EMAIL_ENV = {
  host: "DRAFTMESH_EMAIL_HOST",
  port: "DRAFTMESH_EMAIL_PORT",
  security: "DRAFTMESH_EMAIL_SECURITY",
  username: "DRAFTMESH_EMAIL_USERNAME",
  password: "DRAFTMESH_EMAIL_PASSWORD",
  from: "DRAFTMESH_EMAIL_FROM",
} as const;
type Key = keyof typeof EMAIL_ENV;
const KEYS = Object.keys(EMAIL_ENV) as Key[];

const DEFAULT_PORTS: Record<EmailConfig["security"], number> = { starttls: 587, tls: 465, none: 25 };
const DEFAULT_NAME = "DraftMesh";
const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);
const CONTROL = /\p{Cc}/u;
const ADDRESS = /^[^\s@<>,;:"()[\]\\]+@[^\s@<>,;:"()[\]\\]+$/;

/** `file` is the raw `email:` mapping. undefined when no key is set in it or the environment. */
export function parseEmailConfig(file: Record<string, unknown>, env: NodeJS.ProcessEnv): EmailConfig | undefined {
  for (const k of Object.keys(file)) {
    if (!(KEYS as string[]).includes(k)) {
      throw new ConfigError(`Unknown config key "email.${k}"; remove it (allowed under email: ${KEYS.join(", ")}).`);
    }
  }
  const label = (k: Key): string => `email.${k} (or ${EMAIL_ENV[k]})`;
  /** The trimmed value; the environment wins, and an empty variable is unset. Never echoes the value. */
  const text = (k: Key): string | null => {
    const fromEnv = env[EMAIL_ENV[k]];
    const v = fromEnv !== undefined && fromEnv !== "" ? fromEnv : file[k];
    if (v === undefined || v === null) return null;
    const s = typeof v === "number" && k === "port" ? String(v) : v;
    if (typeof s !== "string" || s.trim() === "" || CONTROL.test(s)) {
      throw new ConfigError(`${label(k)} must be a non-empty string on one line.`);
    }
    return s.trim();
  };
  const values = Object.fromEntries(KEYS.map((k) => [k, text(k)])) as Record<Key, string | null>;
  if (KEYS.every((k) => values[k] === null)) return undefined;

  const required = (k: Key): string => {
    const v = values[k];
    if (v === null) throw new ConfigError(`${label(k)} is required to send email; set it, or remove the other email settings.`);
    return v;
  };
  const host = required("host");
  if (/[\s/@]/.test(host)) throw new ConfigError(`${label("host")} must be a host name such as smtp.example.com, without smtp:// or a port.`);

  const security = values.security ?? "starttls";
  if (security !== "starttls" && security !== "tls" && security !== "none") {
    throw new ConfigError(`${label("security")} must be starttls, tls or none.`);
  }
  const port = values.port === null ? DEFAULT_PORTS[security] : Number(values.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConfigError(`${label("port")} must be an integer from 1 to 65535.`);
  }

  const { username, password } = values;
  if ((username === null) !== (password === null)) {
    throw new ConfigError(`${label("username")} and ${label("password")} go together; set both or neither.`);
  }
  if (password !== null && security === "none" && !LOOPBACK.has(host.toLowerCase())) {
    throw new ConfigError(`${label("security")} none would send the password unencrypted to ${host}; use starttls or tls.`);
  }

  const from = required("from");
  const named = /^(.*)<([^<>]*)>$/.exec(from);
  const address = (named?.[2] ?? from).trim();
  if (!ADDRESS.test(address)) {
    throw new ConfigError(`${label("from")} must be an address such as docs@example.com or "Docs <docs@example.com>".`);
  }
  const name = (named?.[1] ?? "").trim().replace(/^"(.*)"$/, "$1") || DEFAULT_NAME;
  return { host, port, security, username, password, from: { name, address } };
}
