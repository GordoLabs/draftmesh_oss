// The DeployerApi of a Deployer server's pages: every call goes to the server that sent them. What is
// about the person's own computer (the clipboard, a file, a new tab) happens here in the browser.
import { CALL_NAMES, type CallName, type Calls } from "../main/ipc";
import { LINKS } from "../main/links";
import type { DeployerApi, DeploymentView, PickedFile, Result } from "../shared/contract";
import type { AdminApi, AdminCall, CallReply, ServerEvent } from "../shared/server-contract";

export interface ServerApi {
  api: DeployerApi;
  admin: AdminApi;
  signOut(): void;
}

const RETRY_MS = 3000;
/** One character more than the server takes: enough for it to say that the file is too large. */
const FILE_LENGTH = 64 * 1024 + 1;

export function createHttpApi(): ServerApi {
  const post = async (path: string, args: unknown[]): Promise<CallReply> => {
    const response = await fetch(`/api/${path}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ args }),
    }).catch(() => { throw new Error("The Deployer's server could not be reached."); });
    // Signed out, or access was taken away: the server says what comes now.
    if (response.status === 401 || response.status === 403) {
      const { error } = await response.json().catch(() => ({})) as { error?: string };
      if (error === "signed_out" || error === "no_access") {
        location.reload();
        return new Promise<never>(() => undefined);
      }
    }
    if (!response.ok) throw new Error(`The Deployer's server answered with an error (${response.status}).`);
    return await response.json() as CallReply;
  };
  const admin = (name: AdminCall) => async (...args: unknown[]) => (await post(`admin/${name}`, args)).value;

  /** Opens a tab right away, because a browser allows that only in answer to a click. */
  const opening = (name: CallName) => async (id: string): Promise<Result<null>> => {
    const tab = window.open("", "_blank");
    try {
      const reply = await post(`call/${name}`, [id]);
      if (!reply.open) tab?.close();
      else if (tab) {
        tab.opener = null;
        tab.location.replace(new URL(reply.open, location.href));
      } else location.assign(reply.open);
      return reply.value as Result<null>;
    } catch (error) {
      tab?.close();
      throw error;
    }
  };

  const changed = new Set<(view: DeploymentView) => void>();
  const removed = new Set<(id: string) => void>();
  let known = new Set<string>();
  const gone = (id: string): void => {
    if (known.delete(id)) for (const listener of removed) listener(id);
  };
  const seen = (view: DeploymentView): void => {
    known.add(view.id);
    for (const listener of changed) listener(view);
  };
  let stream: EventSource | null = null;
  const listen = (): void => {
    stream = new EventSource("/api/events");
    stream.onmessage = ({ data }: MessageEvent<string>) => {
      const event = JSON.parse(data) as ServerEvent;
      if (event.type === "changed") return seen(event.view);
      if (event.type === "removed") return gone(event.id);
      // After a break: everything that happened meanwhile.
      const now = new Set(event.views.map((view) => view.id));
      for (const id of [...known]) if (!now.has(id)) gone(id);
      event.views.forEach(seen);
    };
    stream.onerror = () => {
      // The browser tries again by itself, except after an answer such as "signed out" or "restarting".
      if (stream?.readyState !== EventSource.CLOSED) return;
      setTimeout(() => void post("admin/me", []).then(listen, listen), RETRY_MS);
    };
  };

  const calls = Object.fromEntries(CALL_NAMES.map((name) => [name, async (...args: unknown[]) => (await post(`call/${name}`, args)).value])) as unknown as Calls;
  return {
    api: {
      ...calls,
      async list() {
        const views = (await post("call/list", [])).value as DeploymentView[];
        known = new Set(views.map((view) => view.id));
        return views;
      },
      onChange(listener) {
        changed.add(listener);
        if (!stream) listen();
        return () => void changed.delete(listener);
      },
      onRemoved(listener) {
        removed.add(listener);
        return () => void removed.delete(listener);
      },
      openSite: opening("openSite"),
      openSetupLink: opening("openSetupLink"),
      openLink: async (link) => void window.open(LINKS[link], "_blank", "noopener"),
      copyText: (text) => navigator.clipboard.writeText(text),
      pickFile: async (purpose) => {
        const file = await chooseFile(purpose === "gcp-key" ? ".json,application/json" : "");
        return file && (await post("call/pickFile", [file.name, (await file.text()).slice(0, FILE_LENGTH)])).value as PickedFile;
      },
      revealFolder: async () => undefined,
    },
    admin: {
      me: admin("me"), people: admin("people"), invite: admin("invite"), cancelInvite: admin("cancelInvite"),
      setAccess: admin("setAccess"), activity: admin("activity"),
    } as AdminApi,
    signOut,
  };
}

function chooseFile(accept: string): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    input.addEventListener("change", () => resolve(input.files?.[0] ?? null));
    input.addEventListener("cancel", () => resolve(null));
    input.click();
  });
}

/** A form, because the answer can lead on to the identity provider. The cookie is there for this. */
function signOut(): void {
  const csrf = /(?:^|;\s*)(?:__Host-)?dm_csrf=([^;]*)/.exec(document.cookie)?.[1] ?? "";
  const form = document.createElement("form");
  form.method = "post";
  form.action = "/auth/logout";
  const field = document.createElement("input");
  field.type = "hidden";
  field.name = "csrf";
  field.value = decodeURIComponent(csrf);
  form.append(field);
  document.body.append(form);
  form.submit();
}
