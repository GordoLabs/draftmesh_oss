// Account control: the Sign in / Sign out surface in the avatar menu.
//
// What it renders depends on the server's sign-in provider, read from
// cloudAuthStore (GET /v1/auth/me):
//   - "local" (provider `none`): no button and no "Signed out" text, only a
//     muted line saying this server has no sign-in.
//   - "signed_in": Sign out, behind a two-step confirm, then
//     cloudAuthStore.signOut() (a form POST to /auth/logout).
//   - "signed_out": Sign in, which navigates to /auth/login.
//   - "loading" / "error": nothing.
//
// Honesty invariants:
//   - Never renders "Unknown"; uses the shared AuthorAttribution formatter.
//   - Never optimistic: identity text comes from a store the server
//     confirmed, never from "the flow probably worked".

import { useEffect, useState, type JSX } from "react";
import type { CloudAuthStore } from "../workspaces/cloud-auth-store";
import { useCloudAuth } from "../workspaces/use-cloud-auth";
import type { IdentityStore } from "../workspaces/identity-store";
import { goToLogin } from "../workspaces/login-href";
import { AuthorAttribution } from "./author-label";
import { IdentityDisplay } from "./identity-affordance";

const LINK_BUTTON_CLASSES =
  "text-[11px] font-medium text-zinc-500 hover:text-zinc-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:opacity-50";

export interface AccountControlProps {
  /** Ask the Account menu to show its existing sign-out confirmation. */
  signOutRequestNonce?: number;
  cloudAuthStore: CloudAuthStore;
  /** Fired after a successful sign-out, so the caller can refresh cross-store state. */
  onSignedOut?: () => void;
  /** Complete the current document save before ending the session. */
  onBeforeSignOut?: () => Promise<boolean>;
}

// ---------------------------------------------------------------------------
// Identity text
// ---------------------------------------------------------------------------

function SignedInAs(props: { name: string | undefined }): JSX.Element {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className="text-[11px] text-zinc-500">
        {props.name !== undefined ? "Signed in as" : "Signed in"}
      </span>
      {props.name !== undefined ? (
        <AuthorAttribution
          author={props.name}
          principalKind="user"
          className="max-w-[160px] text-[11px] text-zinc-700"
        />
      ) : null}
    </span>
  );
}

/**
 * WHO YOU ARE. Split from the Sign in / Sign out button below; both read the
 * same store, and neither owns state the other needs.
 *
 * Signed in → the AuthKit user. Signed out → the identity store's display
 * name when one is supplied, so attribution is visible before sign-in.
 */
export function AccountIdentity(props: {
  cloudAuthStore: CloudAuthStore;
  identityStore?: IdentityStore;
}): JSX.Element | null {
  const cloudAuth = useCloudAuth(props.cloudAuthStore);
  if (cloudAuth.status === "signed_in") {
    return <SignedInAs name={cloudAuth.user.name ?? cloudAuth.user.email} />;
  }
  if (props.identityStore !== undefined) {
    return <IdentityDisplay store={props.identityStore} />;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Main export
// ---------------------------------------------------------------------------

type ConfirmPhase = "idle" | "armed" | "pending";

export function AccountControl(props: AccountControlProps): JSX.Element | null {
  const { cloudAuthStore } = props;
  const cloudAuth = useCloudAuth(cloudAuthStore);

  const [phase, setPhase] = useState<ConfirmPhase>("idle");
  const [signOutError, setSignOutError] = useState<string | null>(null);

  useEffect(() => {
    if (props.signOutRequestNonce) setPhase("armed");
  }, [props.signOutRequestNonce]);

  const signedIn = cloudAuth.status === "signed_in";

  async function handleConfirmSignOut(): Promise<void> {
    setPhase("pending");
    setSignOutError(null);

    if (props.onBeforeSignOut && !(await props.onBeforeSignOut())) {
      setSignOutError("Save your edits before signing out");
      setPhase("idle");
      return;
    }

    await cloudAuthStore.signOut();
    setPhase("idle");
    props.onSignedOut?.();
  }

  // Provider `none`: there is nobody to sign in as and nothing to sign out of.
  if (cloudAuth.status === "local") {
    return (
      <div className="flex items-center gap-2">
        <span data-dm-account-local="true" className="px-2.5 text-[11px] text-zinc-500">
          Local owner, no sign-in on this server
        </span>
      </div>
    );
  }
  // Not yet known, or unreadable: offer neither door rather than a wrong one.
  if (cloudAuth.status === "loading" || cloudAuth.status === "error") return null;

  return (
    <div className="flex items-center gap-2">
      {cloudAuth.sessionExpired ? (
        <span role="status" aria-live="polite" className="text-[11px] text-amber-700">
          Your session ended
        </span>
      ) : null}

      {signedIn ? (
        phase === "armed" ? (
          <span className="inline-flex items-center gap-1.5">
            <span className="text-[11px] text-zinc-700">Sign out?</span>
            <button
              type="button"
              onClick={() => { setSignOutError(null); setPhase("idle"); }}
              className="rounded border border-zinc-300 bg-white px-2 py-0.5 text-[11px] font-medium text-zinc-700 hover:bg-zinc-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => { void handleConfirmSignOut(); }}
              // Sized to the Cancel beside it, not to the panel-level primary:
              // this pair lives inline in the 11px header strip.
              className="rounded dm-btn-primary px-2 py-0.5 text-[11px] font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
            >
              Confirm sign-out
            </button>
          </span>
        ) : (
          <button
            type="button"
            aria-label="Sign out of DraftMesh"
            disabled={phase === "pending"}
            onClick={() => { setSignOutError(null); setPhase("armed"); }}
            className={LINK_BUTTON_CLASSES}
          >
            {phase === "pending" ? "Signing out…" : "Sign out"}
          </button>
        )
      ) : (
        <button
          type="button"
          aria-label="Sign in to DraftMesh"
          onClick={() => goToLogin()}
          className={LINK_BUTTON_CLASSES}
        >
          Sign in
        </button>
      )}

      {signOutError !== null ? (
        <span role="alert" className="text-[11px] text-red-600">
          {signOutError}
        </span>
      ) : null}
    </div>
  );
}
