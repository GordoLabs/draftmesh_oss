// The User-Agent every hosted request the draftmesh CLI makes carries
// (issue #1609): `draftmesh/<version>`, the version `draftmesh --version`
// prints. The hosted service reduces it to a client kind and a short hash
// (fraud detection Phase 0); it never stores the text. Requests to the sign-in
// provider (login.ts's device flow) are not hosted requests and do not use it.
//
// Light on purpose: version.ts evaluates nothing of the daemon.

import { DAEMON_VERSION } from "../version.js";

export const CLI_USER_AGENT = `draftmesh/${DAEMON_VERSION}`;

/** Spread into a hosted request's headers. */
export function cliUserAgentHeader(): { "User-Agent": string } {
  return { "User-Agent": CLI_USER_AGENT };
}
