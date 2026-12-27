import { useEffect, useRef, useState, type JSX } from "react";
import type { DaemonRequest } from "../connection/connection-store";
import type { InstanceResult } from "./instance-errors";
import {
  loadDirectory,
  setDirectoryRole,
  startDirectory,
  stopDirectory,
  type DirectoryJson,
  type InviteRole,
} from "./members-api";

/**
 * Settings → Members → Directory sync: an owner connects the company's directory (SCIM), which then adds
 * and removes people by itself. Hidden where the server's sign-in has no use for it.
 */
export interface DirectoryBlockProps {
  request: DaemonRequest;
  buttonClass: string;
  selectClass: string;
}

type State = { status: "loading" } | { status: "error"; text: string } | { status: "ready"; directory: DirectoryJson | null };
type Asking = "replace" | "stop" | null;

function CopyField(props: { label: string; value: string; buttonClass: string }): JSX.Element {
  const { label, value, buttonClass } = props;
  const [copied, setCopied] = useState(false);
  const ref = useRef<HTMLInputElement>(null);
  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
    } catch {
      ref.current?.focus();
      ref.current?.select();
    }
  }
  return (
    <div className="flex flex-col gap-1 text-[12px] text-[#40505d]">
      {label}
      <span className="flex items-center gap-2">
        <input
          ref={ref}
          aria-label={label}
          readOnly
          value={value}
          onFocus={(e) => e.currentTarget.select()}
          className="min-w-0 flex-1 rounded-md border border-[#b9bdbe] bg-[#f5f3ed] px-2 py-1 font-mono text-[12px] text-[#172632]"
        />
        <button type="button" className={buttonClass} aria-label={`Copy ${label.toLowerCase()}`} onClick={() => void copy()}>
          {copied ? "Copied" : "Copy"}
        </button>
      </span>
    </div>
  );
}

function activityText(directory: DirectoryJson): string {
  if (directory.lastUsedAt === null) return "Your directory has not connected yet.";
  const people = directory.people === 1 ? "1 person" : `${directory.people} people`;
  return `${people} from your directory. Last heard from it ${new Date(directory.lastUsedAt).toLocaleString()}.`;
}

export function DirectoryBlock(props: DirectoryBlockProps): JSX.Element | null {
  const { request, buttonClass, selectClass } = props;
  const [state, setState] = useState<State>({ status: "loading" });
  const [loadKey, setLoadKey] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [asking, setAsking] = useState<Asking>(null);
  // Shown once, held only here: never stored, never put in the address bar.
  const [token, setToken] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setState({ status: "loading" });
    void loadDirectory(request).then((r) => {
      if (live) setState(r.ok ? { status: "ready", directory: r.value } : { status: "error", text: r.text });
    });
    return () => {
      live = false;
    };
  }, [request, loadKey]);

  async function run<T>(call: Promise<InstanceResult<T>>, done: (value: T) => void): Promise<void> {
    setBusy(true);
    setError(null);
    const r = await call;
    setBusy(false);
    setAsking(null);
    if (r.ok) done(r.value);
    else setError(r.text);
  }
  const show = (directory: DirectoryJson | null): void => setState({ status: "ready", directory });
  const start = (): Promise<void> =>
    run(startDirectory(request), (value) => {
      show(value.directory);
      setToken(value.token);
    });
  const stop = (): Promise<void> =>
    run(stopDirectory(request), (directory) => {
      show(directory);
      setToken(null);
    });

  if (state.status === "loading" || (state.status === "ready" && state.directory === null)) return null;
  const directory = state.status === "ready" ? state.directory : null;

  return (
    <div className="flex flex-col gap-3" data-dm-settings-directory="true">
      <h4 className="text-[14px] font-bold text-[#172632]">Directory sync</h4>
      {directory === null ? (
        <div role="alert" className="flex items-center gap-3 text-[13px] text-[#9b2c2c]">
          <span>{state.status === "error" ? state.text : null}</span>
          <button type="button" className={buttonClass} onClick={() => setLoadKey((k) => k + 1)}>
            Try again
          </button>
        </div>
      ) : (
        <>
          <p className="text-[12px] text-[#5a6874]">
            Let your company's directory, such as Microsoft Entra ID or Okta, add people here and take their access away
            when they leave. It uses SCIM 2.0.
          </p>
          {directory.enabled ? (
            <>
              <p className="text-[13px] text-[#172632]">{activityText(directory)}</p>
              <CopyField label="Address" value={directory.url} buttonClass={buttonClass} />
              {token !== null ? (
                <div className="flex flex-col gap-1 rounded-md border border-[#d9dcd9] bg-white px-3 py-2">
                  <CopyField key={token} label="Token" value={token} buttonClass={buttonClass} />
                  <p className="text-[12px] text-[#5a6874]">
                    This token is shown once. Paste it and the address into your directory's provisioning settings.
                  </p>
                </div>
              ) : null}
              <div className="flex flex-wrap items-center gap-2 text-[12px] text-[#40505d]">
                <label className="flex items-center gap-2">
                  People it adds join as
                  <select
                    className={selectClass}
                    value={directory.joinRole}
                    disabled={busy}
                    onChange={(e) => {
                      const role: InviteRole = e.target.value === "editor" ? "editor" : "commenter";
                      void run(setDirectoryRole(request, role), show);
                    }}
                  >
                    <option value="commenter">Commenter</option>
                    <option value="editor">Editor</option>
                  </select>
                </label>
                <span className="flex-1" />
                <button type="button" className={buttonClass} disabled={busy || asking !== null} onClick={() => setAsking("replace")}>
                  Replace token
                </button>
                <button type="button" className={buttonClass} disabled={busy || asking !== null} onClick={() => setAsking("stop")}>
                  Turn off
                </button>
              </div>
              {asking !== null ? (
                <div
                  role="group"
                  aria-label={asking === "stop" ? "Confirm turning off directory sync" : "Confirm replacing the token"}
                  className="flex flex-wrap items-center gap-2 rounded-md bg-[#fbf3e6] px-3 py-2 text-[12px] text-[#172632]"
                >
                  <span className="min-w-0 flex-1">
                    {asking === "stop"
                      ? "Turn off directory sync? Everyone keeps the access they have now, and people who leave the company are no longer removed."
                      : "Replace the token? The present one stops working at once, and sync pauses until your directory has the new one."}
                  </span>
                  <button type="button" className={buttonClass} disabled={busy} onClick={() => void (asking === "stop" ? stop() : start())}>
                    {asking === "stop" ? "Yes, turn off" : "Yes, replace"}
                  </button>
                  <button type="button" className={buttonClass} disabled={busy} onClick={() => setAsking(null)}>
                    Cancel
                  </button>
                </div>
              ) : null}
            </>
          ) : (
            <div>
              <button type="button" className={buttonClass} disabled={busy} onClick={() => void start()}>
                Turn on directory sync
              </button>
            </div>
          )}
          {error !== null ? (
            <p role="alert" className="text-[12px] text-[#9b2c2c]">
              {error}
            </p>
          ) : null}
        </>
      )}
    </div>
  );
}
