import type { UserError } from "../shared/contract";

const DETAIL_LIMIT = 6000;
const LOG_LIMIT = 2000;

/** Replaces each secret, as given, JSON-escaped, and line by line when it spans several. */
export function makeRedactor(secrets: string[]): (text: string) => string {
  const forms = new Set<string>();
  for (const secret of secrets) {
    const lines = secret.split(/\r?\n/);
    const long = lines.length > 1 ? lines.map((l) => l.trim()).filter((l) => l.length >= 16) : [];
    for (const form of [secret, secret.trim(), ...long]) {
      if (form.length < 4) continue;
      forms.add(form);
      forms.add(JSON.stringify(form).slice(1, -1));
    }
  }
  const ordered = [...forms].sort((a, b) => b.length - a.length);
  return (text) => ordered.reduce((out, form) => out.split(form).join("[hidden]"), text);
}

export interface Diagnostic {
  summary: string;
  detail: string;
  address?: string;
}

// First match wins, so the narrower causes come first (a quota refusal is often also a 403).
const KNOWN: { match: RegExp; title: string; hint: string }[] = [
  {
    match: /error acquiring the state lock/i,
    title: "An earlier step for this deployment is still running.",
    hint: "Wait a few minutes for it to finish, then try again.",
  },
  {
    match: /saved plan is stale/i,
    title: "The deployment changed after this plan was made.",
    hint: "Go back and review the changes again.",
  },
  {
    match: /no space left on device|not enough space on the disk/i,
    title: "This computer's disk is full.",
    hint: "Free up some space, then try again.",
  },
  {
    match: /SERVICE_DISABLED|accessNotConfigured|API has not been used in project/i,
    title: "A Google Cloud service this deployment needs is turned off.",
    hint: "Turn on the Compute Engine API for your project in the Google Cloud console, wait a few minutes, then try again.",
  },
  {
    match: /quota|LimitExceeded|exceed your \S+ limit|limit (has been )?(exceeded|reached)|maximum number of/i,
    title: "Your cloud account has reached one of its limits.",
    hint: "Delete something you no longer use, pick a smaller size or another region, or ask the provider to raise the limit. Then try again.",
  },
  {
    match: /InsufficientInstanceCapacity|ZONE_RESOURCE_POOL_EXHAUSTED|requested (instance type|configuration)[^\n]*not supported|size is (not available|unavailable)|not available in (this|the) (region|zone)/i,
    title: "This machine size is not available in the chosen region right now.",
    hint: "Pick another size, or another region, and try again.",
  },
  {
    match: /ssh: (handshake failed|unable to authenticate)|timeout - last error|error connecting to (the )?(remote )?host/i,
    title: "The app could not sign in to the server.",
    hint: "Check that the server is on, that its address is right and that it accepts SSH connections. Then connect to it again.",
  },
  {
    match: /remote-exec provisioner error|error executing "/i,
    title: "Setting up the server did not finish.",
    hint: "The details below show where it stopped. Trying again is safe.",
  },
  {
    match: /InvalidClientTokenId|SignatureDoesNotMatch|AuthFailure|ExpiredToken|RequestExpired|InvalidAccessKeyId|no valid credential sources|failed to refresh cached credentials|unable to authenticate you|invalid_grant|invalid authentication credentials|could not find default credentials|(status code:?|error|POST|GET)[^\n]{0,200}\b401\b/i,
    title: "Your cloud account did not accept the sign-in details.",
    hint: "They may have expired or been deleted. Connect the account again, then retry.",
  },
  {
    match: /UnauthorizedOperation|AccessDenied|not authorized to perform|you are not authorized|PERMISSION_DENIED|insufficientPermissions|insufficient authentication scopes|required '[^']+' permission|\b403\b|forbidden/i,
    title: "Your sign-in details are not allowed to do this.",
    hint: "Give them the permissions the connect step lists, or connect with an account that has them. Then try again.",
  },
  {
    match: /already exists|already in use|alreadyExists|\.Duplicate\b|name is already|name has already been taken/i,
    title: "Something with this name already exists in your cloud account.",
    hint: "Choose another name for this deployment, or remove the old one from your cloud account. Then try again.",
  },
  {
    match: /no such host|dial tcp|network is unreachable|connection (refused|reset)|i\/o timeout|TLS handshake timeout|could not connect to|failed to (query|retrieve)[^\n]*(provider|registry)|failed to install provider|Client\.Timeout|proxyconnect/i,
    title: "This computer could not reach the internet or the cloud provider.",
    hint: "Check your internet connection, and any VPN or firewall, then try again.",
  },
];

/** `log`: output worth showing beside the diagnostics, oldest first. */
export function terraformError(
  fallbackTitle: string, diagnostics: Diagnostic[], log: string[], redact: (text: string) => string,
): UserError {
  // Terraform wraps long messages, so a phrase can hold a line break.
  const flat = diagnostics.map((d) => `${d.summary}\n${d.detail}`.replace(/\s+/g, " ")).join("\n");
  const known = KNOWN.find((k) => k.match.test(flat || log.join("\n")));
  const text = redact(
    diagnostics.map((d) => [d.address ? `${d.summary} (${d.address})` : d.summary, d.detail].filter(Boolean).join("\n")).join("\n\n"),
  );
  const tail = redact(log.join("\n").trim());
  const detail = [
    text.length > DETAIL_LIMIT ? `${text.slice(0, DETAIL_LIMIT)}\n...` : text,
    tail.length > LOG_LIMIT ? `...\n${tail.slice(-LOG_LIMIT)}` : tail,
  ].filter(Boolean).join("\n\n");
  return {
    title: known?.title ?? fallbackTitle,
    hint: known?.hint ?? "Try again. If it keeps failing, the details below say what went wrong.",
    ...(detail ? { detail } : {}),
  };
}
