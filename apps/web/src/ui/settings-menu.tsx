// The avatar menu: one `role="dialog"` named "Account", opened from the avatar
// in the header. It holds four things and nothing else:
//
//   1. You: who you are (the account, or the local display name and its
//      editor), the host this page is served from, and AccountControl (Sign in
//      / Sign out, or a "no sign-in" line under provider `none`).
//   2. Settings: one row that closes the menu and opens the routed Settings
//      surface at `?settings=members` (settings/settings-route.ts).
//   3. Help & user guide: the lazy HelpPanel. It is also the one listener for
//      HELP_OPEN_EVENT, so a HelpLink anywhere in the app opens the guide here.
//   4. The version line, when the shell knows the build.
//
// Every optional affordance is ABSENT without its prop, never disabled.

import {
  lazy,
  Suspense,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import type { IdentityStore, IdentityState } from "../workspaces/identity-store";
import type { CloudAuthState } from "../workspaces/cloud-auth-store";
import { AccountControl, type AccountControlProps } from "./account-control";
import { HELP_TOPIC_METADATA } from "../help/topics";
import { HELP_OPEN_EVENT } from "./help-link";
import type { DaemonRequest } from "../connection/connection-store";
import { helpTopicDimension, recordUiEvent } from "../connection/ui-events";
import { writeSettingsRoute } from "../settings/settings-route";

const HelpPanel = lazy(async () => {
  const module = await import("./help-panel");
  return { default: module.HelpPanel };
});

const MENU_ROW = "flex min-h-9 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-[13px] text-zinc-700 hover:bg-zinc-100 hover:text-zinc-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent";
const MENU_HEADING = "dm-section-label px-2.5 pb-1 pt-2.5";
/** A hairline between sections. */
const MENU_SEPARATOR = "my-1 h-px shrink-0 bg-zinc-200/80";
const MENU_PANEL = "absolute right-0 top-full z-50 mt-1.5 flex max-h-[calc(100dvh-80px)] max-w-[calc(100vw-32px)] flex-col gap-0.5 overflow-y-auto rounded-xl border border-zinc-200 bg-white p-2 shadow-[0_12px_32px_rgba(23,38,50,.2)]";

type MenuIconName = "settings" | "help";
function MenuIcon({ name }: { name: MenuIconName }): JSX.Element {
  return <svg aria-hidden="true" width={16} height={16} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="shrink-0">
    {name === "settings" ? <><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" /></> : null}
    {name === "help" ? <><circle cx="12" cy="12" r="9" /><path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.7.3-1 .8-1 1.5M12 17h.01" /></> : null}
  </svg>;
}

/** The trailing chevron on a row that opens a surface. Decorative only. */
function RowChevron(): JSX.Element {
  return <svg aria-hidden="true" width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="ml-auto shrink-0 text-zinc-400"><path d="m9 6 6 6-6 6" /></svg>;
}

export interface SettingsMenuProps {
  /** POST /v1/ui-events sink (unchanged). */
  uiEventRequest?: DaemonRequest;
  /** Sign-out; AccountControlProps unchanged (§4.2). */
  accountControl?: AccountControlProps;
  /** Host shown under the name, e.g. "127.0.0.1:4400" (unchanged). */
  accountHost?: string | null;
  identityStore?: IdentityStore;
  /** The signed-in member (session providers only). */
  account?: { displayName?: string; email?: string };
  /** Version line and Help footer. The shell passes daemonBuildLabel(...) from support/build-label. */
  buildLabel?: string;
}

const noStoreSubscribe = (): (() => void) => () => {};
const noCloudState = (): CloudAuthState | null => null;
const noIdentityState = (): IdentityState | null => null;

/** A bare host, or a full origin reduced to its host. Empty → null. */
function hostLine(raw: string | null | undefined): string | null {
  const value = raw?.trim() ?? "";
  if (value === "") return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    try {
      return new URL(value).host || value;
    } catch {
      return value;
    }
  }
  return value;
}

function identityDisplayName(state: IdentityState | null): string | null {
  if (state === null) return null;
  const name =
    state.kind === "ready"
      ? state.principal.displayName
      : state.kind === "error"
        ? state.lastKnown?.displayName
        : null;
  const trimmed = name?.trim() ?? "";
  return trimmed === "" ? null : trimmed;
}

export function SettingsMenu(props: SettingsMenuProps): JSX.Element {
  const [open, setOpen] = useState(false);
  // `null` = closed; a string = open at that topic. One state, so the menu's
  // own row and a HelpLink anywhere in the app cannot disagree about where the
  // guide opens.
  const [helpTopicId, setHelpTopicId] = useState<string | null>(null);
  const helpOpen = helpTopicId !== null;
  const [signOutRequestNonce, setSignOutRequestNonce] = useState(0);
  const panelRef = useRef<HTMLDivElement>(null);
  const avatarRef = useRef<HTMLButtonElement>(null);
  /** Where focus returns when the guide closes — see `closeHelp` below. */
  const helpReturnFocusRef = useRef<HTMLElement | null>(null);

  // The sign-in provider's answer, when the shell hands over the store. Under
  // provider `none` ("local") there is no account, and the menu must not call
  // the reader "Signed out" or offer "Sign in".
  const cloudStore = props.accountControl?.cloudAuthStore;
  const cloudState = useSyncExternalStore(
    cloudStore?.subscribe ?? noStoreSubscribe,
    cloudStore?.getState ?? noCloudState,
    cloudStore?.getState ?? noCloudState,
  );
  const identityState = useSyncExternalStore(
    props.identityStore?.subscribe ?? noStoreSubscribe,
    props.identityStore?.getState ?? noIdentityState,
    props.identityStore?.getState ?? noIdentityState,
  );

  /**
   * The nav sink is a best-effort count with no bearing on what renders, so
   * every emitter reads the request off a ref rather than taking it as a
   * dependency: the Help deep-link listener below is mounted once with `[]`.
   */
  const uiEventRequestRef = useRef(props.uiEventRequest);
  uiEventRequestRef.current = props.uiEventRequest;
  function recordNav(
    eventName: Parameters<typeof recordUiEvent>[1],
    dimension: Parameters<typeof recordUiEvent>[2] = "",
  ): void {
    const request = uiEventRequestRef.current;
    if (request !== undefined) recordUiEvent(request, eventName, dimension);
  }

  /** One opener, so `web.help.open`'s dimension is the topic that opened. */
  function openHelpAt(topicId: string): void {
    recordNav("web.help.open", helpTopicDimension(topicId));
    setHelpTopicId(topicId);
  }

  /** `web.nav.settings_open`, recorded at most once per menu open. */
  const settingsOpenRecorded = useRef(false);
  function noteSettingsOpen(): void {
    if (settingsOpenRecorded.current) return;
    settingsOpenRecorded.current = true;
    recordNav("web.nav.settings_open");
  }

  function openSettings(): void {
    noteSettingsOpen();
    setOpen(false);
    writeSettingsRoute("members");
  }

  // The command palette's Sign out opens the menu with the confirm armed.
  useEffect(() => {
    const signOut = () => { if (props.accountControl) { setOpen(true); setSignOutRequestNonce((value) => value + 1); } };
    window.addEventListener("dm-palette-sign-out", signOut);
    return () => window.removeEventListener("dm-palette-sign-out", signOut);
  }, [props.accountControl]);

  /**
   * The Help deep link. Any panel in the app can render a `HelpLink`
   * (ui/help-link.tsx) and throw this event; this component owns the guide, so
   * it is the one listener, reachable whether or not the menu is open.
   */
  useEffect(() => {
    function openHelp(event: Event): void {
      const detail = (event as CustomEvent<{ topicId?: unknown; returnFocus?: unknown }>).detail;
      const topicId = detail?.topicId;
      if (typeof topicId !== "string" || topicId === "") return;
      // Where focus goes when the guide closes: the element the deep link
      // names, else the element focused as the event fires (the thrower).
      const named = detail?.returnFocus;
      const active = document.activeElement;
      helpReturnFocusRef.current =
        named instanceof HTMLElement
          ? named
          : active instanceof HTMLElement && active !== document.body
            ? active
            : null;
      openHelpAt(topicId);
    }
    window.addEventListener(HELP_OPEN_EVENT, openHelp);
    return () => window.removeEventListener(HELP_OPEN_EVENT, openHelp);
  }, []);

  /**
   * Close the guide and put focus back where it came from, while that element
   * is still in the document, else on the avatar.
   */
  function closeHelp(): void {
    const target = helpReturnFocusRef.current;
    helpReturnFocusRef.current = null;
    setHelpTopicId(null);
    if (target !== null && target.isConnected) target.focus();
    else avatarRef.current?.focus();
  }

  // Close on Escape and on click outside the panel. The guide owns both while
  // it is open.
  useEffect(() => {
    if (!open || helpOpen) return;

    function handleKeyDown(e: KeyboardEvent): void {
      if (e.key === "Escape") {
        // This Escape belongs to the menu: Settings (a window listener, which
        // runs after this document one) skips a handled Escape, so one press
        // closes the menu and leaves Settings open underneath.
        e.preventDefault();
        setOpen(false);
        avatarRef.current?.focus();
      }
    }

    function handleMouseDown(e: MouseEvent): void {
      if (
        !panelRef.current?.contains(e.target as Node) &&
        !avatarRef.current?.contains(e.target as Node)
      ) {
        setOpen(false);
      }
    }

    document.addEventListener("keydown", handleKeyDown);
    document.addEventListener("mousedown", handleMouseDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("mousedown", handleMouseDown);
    };
  }, [open, helpOpen]);

  /**
   * Arrow keys walk the menu's rows. The panel stays `role="dialog"`: it also
   * holds the name form and an inline sign-out confirm. Rows opt in with
   * `data-dm-menu-row`, so the walk never lands on a Save button.
   */
  function handlePanelKeyDown(e: ReactKeyboardEvent<HTMLDivElement>): void {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    // A text field inside the panel owns its own arrows — they move the caret.
    const target = e.target;
    if (
      target instanceof Element &&
      target.closest(
        'input:not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]), textarea, select, [contenteditable]:not([contenteditable="false"])'
      ) !== null
    ) {
      return;
    }
    const panel = panelRef.current;
    if (panel === null) return;
    const rows = Array.from(
      panel.querySelectorAll<HTMLElement>('button[data-dm-menu-row]:not([disabled]), a[data-dm-menu-row][href]')
    );
    if (rows.length === 0) return;
    e.preventDefault();
    const current = rows.indexOf(document.activeElement as HTMLElement);
    const next =
      e.key === "ArrowDown"
        ? (current + 1) % rows.length
        : current <= 0
          ? rows.length - 1
          : current - 1;
    rows[next]?.focus();
  }

  const cloudStatus = cloudState?.status ?? null;
  const localName = identityDisplayName(identityState);
  /**
   * The name in the panel. Signed in → the account. Signed out under a session
   * provider → "Signed out". Otherwise (provider `none`, no auth store, or not
   * yet known) → the local display name, else "Local owner" ("Account" while
   * the provider is unknown); never "Signed out" when there is no sign-in to
   * be out of.
   */
  const unsettled = cloudStatus === "loading" || cloudStatus === "error";
  const fallbackName = localName ?? (unsettled ? "Account" : "Local owner");
  const panelName =
    props.account !== undefined
      ? props.account.displayName ?? props.account.email ?? "Signed in"
      : cloudStatus === "signed_out"
        ? "Signed out"
        : fallbackName;
  /** The bar's name: the account, else "Sign in" only where signing in is possible, else the local name. */
  const barName =
    props.account?.displayName ?? props.account?.email ??
    (cloudStatus === "signed_out" ? "Sign in" : fallbackName);
  const nameParts = (props.account?.displayName?.trim() || props.account?.email || localName || "?").split(/\s+/);
  const initials = nameParts.length > 1
    ? `${nameParts[0]?.[0] ?? ""}${nameParts[nameParts.length - 1]?.[0] ?? ""}`.toUpperCase()
    : (nameParts[0]?.[0] ?? "?").toUpperCase();
  const host = hostLine(props.accountHost);
  const buildLabel = props.buildLabel?.trim() ? props.buildLabel : undefined;

  return (
    <div className="relative flex items-center">
      <button
        ref={avatarRef}
        type="button"
        aria-label="Account menu"
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => {
          if (!open) {
            settingsOpenRecorded.current = false;
            recordNav("web.nav.account_menu_open");
          }
          setOpen((value) => !value);
        }}
        className={`inline-flex h-8 min-w-0 items-center gap-2 rounded-lg border py-0 pl-1 pr-2 text-zinc-700 hover:bg-zinc-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${open ? "border-zinc-200 bg-zinc-100" : "border-transparent"}`}
      >
        <span aria-hidden="true" className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-accent-200 text-xs font-bold text-accent-700">{initials}</span>
        {/* The bar carries the NAME and nothing else; the host is in the panel. */}
        <span className="hidden max-w-[180px] truncate text-[13px] font-semibold text-zinc-900 sm:inline">{barName}</span>
        <span aria-hidden="true" className="text-[10px] text-zinc-400">▾</span>
      </button>
      {open ? (
        <div
          ref={panelRef}
          role="dialog"
          aria-label="Account"
          onKeyDown={handlePanelKeyDown}
          className={`${MENU_PANEL} w-[280px]`}
        >
          {/* ---------------------------------------------------------- YOU */}
          <div className={MENU_HEADING}>You</div>
          <div className="flex gap-2.5 px-2.5 pb-2 pt-0.5">
            <span aria-hidden="true" className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-accent-200 text-sm font-bold text-accent-700">{initials}</span>
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="break-words text-[13.5px] font-semibold text-zinc-900">{panelName}</span>
              {props.account?.email && props.account.displayName ? <span className="break-words text-xs text-zinc-500">{props.account.email}</span> : null}
              {host !== null ? <span data-dm-account-host="true" className="break-words text-[11px] text-zinc-400">{host}</span> : null}
            </div>
          </div>
          {/* No local name editor: the panel name above already shows the
              /v1/identity display name, and the OSS host answers
              PUT /v1/identity with 501 under every provider, so an editor
              here could never save (p5-interfaces §4.2: shown, not edited). */}
          {props.accountControl !== undefined ? (
            <div className="pb-1 [&>div]:flex-wrap [&>div>button]:min-h-9 [&>div>button]:w-full [&>div>button]:rounded-lg [&>div>button]:px-2.5 [&>div>button]:text-left [&>div>button]:text-[13px] [&>div>button:hover]:bg-zinc-100 [&>div>span]:flex-wrap">
              <AccountControl {...props.accountControl} signOutRequestNonce={signOutRequestNonce} />
            </div>
          ) : null}

          {/* ----------------------------------------------------- SETTINGS */}
          <div className={MENU_SEPARATOR} />
          <button type="button" data-dm-menu-row="settings" onClick={openSettings} className={MENU_ROW}><MenuIcon name="settings" />Settings<RowChevron /></button>

          {/* --------------------------------------------------------- HELP */}
          <button type="button" data-dm-menu-row="help" onClick={() => { helpReturnFocusRef.current = null; openHelpAt(HELP_TOPIC_METADATA[0].id); }} className={MENU_ROW}><MenuIcon name="help" />Help &amp; user guide<RowChevron /></button>

          {/* ------------------------------------------------------ VERSION */}
          {buildLabel !== undefined ? <p className="px-2.5 pt-2 text-[11px] text-zinc-500">DraftMesh {buildLabel}</p> : null}
        </div>
      ) : null}
      {helpTopicId !== null ? (
        <Suspense fallback={null}>
        <HelpPanel
          initialTopicId={helpTopicId}
          {...(buildLabel !== undefined ? { buildLabel } : {})}
          onClose={closeHelp}
        />
        </Suspense>
      ) : null}
    </div>
  );
}
