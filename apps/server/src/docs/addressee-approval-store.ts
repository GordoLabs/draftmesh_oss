// ---------------------------------------------------------------------------
// The ADDRESSEE decide-right (ADR-008 Amendment 2026-09-06 §A.2).
//
// A signed-in human who is the RESOLVED addressee of an OPEN sign-off request
// on a document — one somebody else created, addressed to them by principal
// id — may record a decision whatever capability they hold. The choke-point
// admits such a caller through the `approval_answer` op (rated `view` — "may
// read the document at all"); THIS wrapper is where the ask is verified,
// against the CURRENT document, inside the write:
//
//   recordApproval → read the doc → an open `approval_request` that admits
//   the caller (`addresseeDecideRight`, the ONE rule the desktop and phone
//   surfaces read too — issues #274, #269)? → delegate to the unrestricted
//                                            store
//                                          : `forbidden` (the caller
//                                            legitimately knows the document
//                                            exists — they can read it).
//
// Every other operation goes to `restricted` — the store the caller would
// have got without this arm (view-restricted for a member, path-pinned for a
// grantee) — so the arm grants exactly one thing and nothing beside it.
// Cancelling or reassigning the request withdraws the right on the next call.
// ---------------------------------------------------------------------------

import type { DocPrincipal, DocStore } from "@draftmesh/engine/docs/doc-store";
import {
  addresseeDecideRight,
  type DecideRightMarker,
} from "@draftmesh/engine/docs/addressee-decide-right";
import { increment } from "@draftmesh/platform/obs/metrics";

export interface AddresseeApprovalOptions {
  /**
   * Ids the caller is ALSO known by, beside the one their writes are stamped
   * with — on the cloud host, the principal row id beside the WorkOS user id
   * (the picker's roster addresses by the former, the session stamps by the
   * latter). The cloud composition passes the same set to the identity route
   * (for the desktop and the phone) and to the backend store's query and
   * auto-close, so the door never admits what another surface refuses (issue
   * #274). See addressee-decide-right.ts.
   */
  aliases?: readonly string[];
}

/**
 * True when `markers` carries an open sign-off request that admits
 * `principal` — addressed to them by id, created by someone else.
 */
export function hasOpenRequestFor(
  markers: readonly DecideRightMarker[],
  principal: Pick<DocPrincipal, "principalId">,
  aliases?: readonly string[]
): boolean {
  return addresseeDecideRight(markers, {
    principalId: principal.principalId,
    ...(aliases !== undefined ? { aliases } : {}),
  }).allowed;
}

export function addresseeApprovalStore(
  inner: DocStore,
  restricted: DocStore,
  opts: AddresseeApprovalOptions = {}
): DocStore {
  return {
    ...restricted,
    async recordApproval(path, input, principal) {
      const current = await restricted.read(path);
      if (!current.ok) return current;
      if (
        current.value.encoding === "binary" ||
        !hasOpenRequestFor(current.value.markers, principal, opts.aliases)
      ) {
        increment("docs.approval.addressee_refused");
        return { ok: false, error: { code: "forbidden" } };
      }
      increment("docs.approval.addressee");
      return inner.recordApproval(path, input, principal);
    },
  };
}
