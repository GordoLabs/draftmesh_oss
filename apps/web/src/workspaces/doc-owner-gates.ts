// The two owner verbs' gates — Share and Ask for sign-off — as ONE definition
// the desktop document view and the phone reader both read (issue #469, spec
// owner-review-loop-design §1: "shown only when the caller could open Share on
// desktop for this doc (same capability gate)").
//
// Honest surface only, like every capability read on the client: the server
// re-authorizes every share route and every marker write. The point is that a
// row the server would refuse is ABSENT on both surfaces, for the same reason,
// so the phone can never offer a door desktop keeps shut (or the reverse).
//
// Pure and editor-free: `mobile/` may import it (root.tsx's chunk rule).

import { capabilityAtLeast, type Capability } from "@draftmesh/contracts";

/**
 * May this caller MANAGE sharing for the document on screen (issue #452)?
 *
 * `shareEnabled` is the HOST half — a cloud host serving the share routes, and
 * (desktop) not a grant-fallback read that was capability-capped (#282).
 * Within that, share management is owner/admin-only on the server
 * (`isShareManagementAction`): a read with no capability ceiling (the owner or
 * an admin), or the auditor's role-admitted read (#285), which may list shares
 * and opens the panel read-only.
 */
export function docShareManageable(args: {
  shareEnabled: boolean;
  capabilityCeiling: Capability | null;
  roleAdmitted: boolean;
}): boolean {
  return args.shareEnabled && (args.capabilityCeiling === null || args.roleAdmitted);
}

/**
 * Is "Ask for sign-off" offered? At the server's own rating (#1170): an
 * `approval_request` is a COMMENT-rated write on every door. #406 F3 drew the
 * verb at edit, which left a commenting launch lead unable to ask from the web
 * while her agent, at the same comment level, could ask for her. A format that
 * carries no markers never offers it.
 */
export function askSignoffAvailable(args: {
  docSupportsMarkers: boolean;
  capabilityCeiling: Capability | null;
}): boolean {
  return (
    args.docSupportsMarkers &&
    (args.capabilityCeiling === null || capabilityAtLeast(args.capabilityCeiling, "comment"))
  );
}

/**
 * May this read upload an image beside the document (#496)? Unrestricted
 * owner/admin/local reads keep their existing path. A capability-capped read
 * additionally needs the server's caller-scoped workspace-edit fact.
 */
export function imageUploadAvailable(args: {
  capabilityCeiling: Capability | null;
  imageUploadAllowed: boolean | undefined;
}): boolean {
  return (
    args.capabilityCeiling === null ||
    (capabilityAtLeast(args.capabilityCeiling, "edit") && args.imageUploadAllowed === true)
  );
}

/**
 * Is "Add photo" offered on the phone (issue #478 F4)? It writes TWO paths:
 * the image under the document's `images/` folder, then the document. On
 * cloud a grant on one document covers that document only — the server
 * matches a grant's exact path or `'*'` — so a per-document editor's upload
 * would be refused. `imageUploadAllowed` is the server's advisory fact that
 * this capped caller also holds workspace-wide edit authority.
 */
export function addPhotoAvailable(args: {
  docSupportsMarkers: boolean;
  capabilityCeiling: Capability | null;
  imageUploadAllowed: boolean | undefined;
}): boolean {
  return args.docSupportsMarkers && imageUploadAvailable(args);
}
