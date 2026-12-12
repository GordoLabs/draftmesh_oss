// The account app's boot-state screens: everything `App` renders before the
// connection reaches `connected` — connecting, unreachable, unauthorized,
// version mismatch, the signed-out "Sign in" card (auth-required), access denied —
// plus the connected-but-unknown-path screen.
//
// They live apart from `connection-screens.tsx` (the protected shell) on
// purpose (#704). A cold signed-out visitor sees only these, and the shell's
// static graph drags in the first-run screens, the workspace stores and
// react-markdown. Keeping this module light lets `main-app.tsx` paint the
// "Sign in" card while the shell stays a lazy import.
//
// KEEP THIS MODULE'S IMPORT GRAPH LIGHT. No `./connection-screens`, no
// `./first-run`, no markdown rendering, no `@lezer/*`, no editor.
// `test/entry-bundle-budget.test.ts` walks this graph and fails if one appears,
// and `bundle-boundaries.ts` checks the emitted chunks at build time.

import { Component, type JSX, type ReactNode } from "react";
import type { ErrorEnvelope } from "@draftmesh/contracts";
import { buildLoginHref } from "../workspaces/login-href";
import { BrandLogo } from "./brand-logo";

function StateLayout(props: { children: ReactNode }): JSX.Element {
  return (
    <main className="flex min-h-screen items-center justify-center bg-zinc-50 px-6">
      <div className="w-full max-w-md rounded-xl border border-zinc-200 bg-white p-8 text-center shadow-sm">
        {/* Decorative: every arm below already names DraftMesh in its own
            heading, so the symbol carries no accessible name of its own. */}
        <div className="mb-6 flex justify-center">
          <BrandLogo variant="mark" height={40} />
        </div>
        {props.children}
      </div>
    </main>
  );
}

// Shown on screens whose own action (retry / reload) may not be enough on its
// own; the sign-in card and the unknown-path screen do not carry it.
function SupportContactLine(): JSX.Element {
  return (
    <p className="mt-4 text-xs text-zinc-500">
      Still stuck?{" "}
      <a href="mailto:support@draftmesh.com" className="underline underline-offset-2">
        Email support@draftmesh.com
      </a>
    </p>
  );
}

export function ConnectingScreen(): JSX.Element {
  return (
    <StateLayout>
      <div role="status" aria-live="polite" aria-busy="true">
        <p className="text-lg font-medium text-zinc-900">Connecting to DraftMesh…</p>
        <p className="mt-2 text-sm text-zinc-500">Reaching the DraftMesh service.</p>
      </div>
    </StateLayout>
  );
}

export function UnreachableScreen(props: { onRetry: () => void }): JSX.Element {
  return (
    <StateLayout>
      <div role="alert">
        <h1 className="text-lg font-semibold text-zinc-900">Can&apos;t reach DraftMesh</h1>
        <p className="mt-2 text-sm text-zinc-600">
          DraftMesh couldn&apos;t reach the service. Check your network connection, then try again.
        </p>
      </div>
      <button
        type="button"
        onClick={props.onRetry}
        className="mt-6 rounded-lg dm-btn-primary px-4 py-2 text-sm font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 focus-visible:ring-offset-2"
      >
        Try again
      </button>
      <SupportContactLine />
    </StateLayout>
  );
}

/**
 * A session provider is configured and nobody is signed in. The button is a
 * plain navigation into `/auth/login`; with `preserveReturnTo === false` (an
 * unknown path) the href carries no `return_to`. Under provider `none` the
 * discovery gate never answers 401, so this screen is never reached.
 */
export function AuthRequiredScreen(props: { preserveReturnTo?: boolean; sessionExpired?: boolean }): JSX.Element {
  const href =
    typeof window === "undefined"
      ? "/auth/login"
      : buildLoginHref(window.location.href, { preserveReturnTo: props.preserveReturnTo });
  return (
    <StateLayout>
      <div>
        <h1 className="text-lg font-semibold text-zinc-900">Sign in to DraftMesh</h1>
        <p className="mt-2 text-sm text-zinc-600">
          {props.sessionExpired === true
            ? "Your session has ended. Sign in again to continue."
            : "This server asks you to sign in."}
        </p>
      </div>
      <a
        href={href}
        className="mt-6 inline-flex rounded-lg dm-btn-primary px-4 py-2 text-sm font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 focus-visible:ring-offset-2"
      >
        Sign in
      </a>
    </StateLayout>
  );
}

/** A connected account reached a pathname the account SPA does not own. */
export function NotFoundScreen(): JSX.Element {
  return (
    <StateLayout>
      <div role="alert">
        <h1 className="text-lg font-semibold text-zinc-900">We couldn&apos;t find that page.</h1>
        <p className="mt-2 text-sm text-zinc-600">
          The address may be mistyped, or the page may no longer be available.
        </p>
      </div>
      <a
        href="/"
        className="mt-6 inline-flex rounded-lg dm-btn-primary px-4 py-2 text-sm font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 focus-visible:ring-offset-2"
      >
        Go to workspace home
      </a>
    </StateLayout>
  );
}

/**
 * Discovery answered 403. Session failures (signed out, expired, disabled
 * member) answer 401 and land on the sign-in card; a 403 here is the host's
 * fetch-metadata / Origin guard refusing a request it could not confirm came
 * from this page — typically a proxy, extension or embedding frame that
 * strips or rewrites the browser's request headers. Not an access grant an
 * owner could change.
 */
export function AccessDeniedScreen(): JSX.Element {
  return (
    <StateLayout>
      <div role="alert">
        <h1 className="text-lg font-semibold text-zinc-900">DraftMesh refused this request</h1>
        <p className="mt-2 text-sm text-zinc-600">
          The server couldn&apos;t confirm the request came from this page. This usually means a proxy,
          browser extension or embedding page changed the request. Open DraftMesh directly at its own
          address in a browser tab, then reload.
        </p>
      </div>
      <button
        type="button"
        onClick={() => window.location.reload()}
        className="mt-6 rounded-lg dm-btn-primary px-4 py-2 text-sm font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 focus-visible:ring-offset-2"
      >
        Reload
      </button>
      <SupportContactLine />
    </StateLayout>
  );
}

export function UnauthorizedScreen(props: { envelope: ErrorEnvelope }): JSX.Element {
  return (
    <StateLayout>
      <div role="alert">
        <h1 className="text-lg font-semibold text-zinc-900">DraftMesh needs to reconnect</h1>
        {/* The contracts-supplied message — never a re-derived string. */}
        <p className="mt-2 text-sm text-zinc-600">{props.envelope.message}</p>
        <p className="mt-2 text-sm text-zinc-500">
          This page lost its connection to the DraftMesh server. Reload the page to reconnect.
        </p>
        <SupportContactLine />
      </div>
      <button
        type="button"
        onClick={() => window.location.reload()}
        className="mt-6 rounded-lg dm-btn-primary px-4 py-2 text-sm font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 focus-visible:ring-offset-2"
      >
        Reload
      </button>
    </StateLayout>
  );
}

export function VersionMismatchScreen(): JSX.Element {
  return (
    <StateLayout>
      <div role="alert">
        <h1 className="text-lg font-semibold text-zinc-900">Update needed</h1>
        <p className="mt-2 text-sm text-zinc-600">
          This page and the DraftMesh server don&apos;t match versions, usually because the server
          was just updated. Reload the page to load the current version.
        </p>
        <SupportContactLine />
      </div>
      <button
        type="button"
        onClick={() => window.location.reload()}
        className="mt-6 rounded-lg dm-btn-primary px-4 py-2 text-sm font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 focus-visible:ring-offset-2"
      >
        Reload
      </button>
    </StateLayout>
  );
}

/**
 * #704: the protected shell is a lazy chunk fetched only once the connection
 * reaches `connected` — possibly long after this page's asset hashes were
 * minted (a deploy in between 404s the old chunk) or over a connection that
 * drops mid-download. React.lazy caches the rejection, so without this the
 * root unmounts to a blank page that no state change can recover. Catch the
 * load failure and offer the one thing that fixes it: a full reload.
 */
export class ShellLoadBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return <ShellLoadFailedScreen onReload={() => window.location.reload()} />;
  }
}

export function ShellLoadFailedScreen(props: { onReload: () => void }): JSX.Element {
  return (
    <StateLayout>
      <div role="alert">
        <h1 className="text-lg font-semibold text-zinc-900">DraftMesh needs to reload</h1>
        <p className="mt-2 text-sm text-zinc-600">
          Part of the app didn&apos;t finish loading, usually because DraftMesh was just updated or the connection
          dropped. Reload the page to continue.
        </p>
      </div>
      <button
        type="button"
        onClick={props.onReload}
        className="mt-6 rounded-lg dm-btn-primary px-4 py-2 text-sm font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 focus-visible:ring-offset-2"
      >
        Reload
      </button>
      <SupportContactLine />
    </StateLayout>
  );
}
