// Settings → Storage → Datastores: the stores a new workspace can be created
// in. The built-in default comes first; an owner adds more by name. The
// server is the authority on every refusal and its words are shown beside the
// form or row they belong to.
//
// The Postgres connection string is a secret: its input is uncontrolled, so
// the value never enters React state or a DOM attribute, and it is cleared
// after every submit attempt. A store URL is never shown back.

import { useEffect, useRef, useState, type FormEvent, type JSX } from "react";
import type { DaemonRequest } from "../connection/connection-store";
import type { StoreKind } from "../workspaces/storage-fact";
import { isOwner, type InstanceCaller } from "./instance-caller";
import { createDatastore, listDatastores, removeDatastore, type DatastoreJson } from "./datastores-api";
import { DATASTORE_FORM_KINDS, toStoreUrl, type DatastoreForm, type DatastoreFormKind } from "./store-url-form";

/** What each store kind is called in Settings (the same words as the workspace table). */
const KIND_LABEL: Readonly<Record<StoreKind, string>> = {
  temp: "Temporary (memory)",
  file: "Folder",
  s3: "S3-compatible bucket",
  github: "GitHub repository",
  postgres: "Postgres",
};

export const DATASTORES_OFF_NOTICE = "The server operator has turned off managing datastores here.";

const BUTTON =
  "rounded border border-zinc-200 bg-white px-2.5 py-1 text-[12px] font-medium text-zinc-700 hover:bg-zinc-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:opacity-40";
const PRIMARY =
  "rounded bg-zinc-900 px-2.5 py-1 text-[12px] font-medium text-white hover:bg-zinc-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 disabled:opacity-40";
const FIELD =
  "rounded border border-zinc-300 bg-white px-2 py-1 text-[12px] focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500";
const LABEL = "block text-[11px] font-medium text-zinc-600";
const ERROR = "text-[12px] text-red-700";
const HINT = "text-[11px] text-zinc-500";

type ListState =
  | { status: "loading" }
  | { status: "error"; text: string }
  | { status: "ready"; datastores: DatastoreJson[]; manageable: boolean };

function isFormKind(v: string): v is DatastoreFormKind {
  return DATASTORE_FORM_KINDS.some((k) => k.kind === v);
}

function TextField(props: {
  id: string;
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  disabled?: boolean;
}): JSX.Element {
  return (
    <div>
      <label htmlFor={props.id} className={LABEL}>
        {props.label}
      </label>
      <input
        id={props.id}
        className={`mt-1 ${FIELD}`}
        value={props.value}
        onChange={(e) => props.onChange(e.target.value)}
        autoComplete="off"
        spellCheck={false}
        {...(props.placeholder !== undefined ? { placeholder: props.placeholder } : {})}
        {...(props.disabled === true ? { disabled: true } : {})}
      />
    </div>
  );
}

function AddDatastoreForm(props: { request: DaemonRequest; onAdded: () => void }): JSX.Element {
  const [name, setName] = useState("");
  const [kind, setKind] = useState<DatastoreFormKind>("file");
  const [path, setPath] = useState("");
  const [bucket, setBucket] = useState("");
  const [prefix, setPrefix] = useState("");
  const [region, setRegion] = useState("");
  const [endpoint, setEndpoint] = useState("");
  const [forcePathStyle, setForcePathStyle] = useState(false);
  const [repo, setRepo] = useState("");
  const [directory, setDirectory] = useState("");
  const [branch, setBranch] = useState("");
  const [pgMode, setPgMode] = useState<"connection" | "server-env">("connection");
  // Uncontrolled on purpose: the connection string never sits in React state.
  const connRef = useRef<HTMLInputElement | null>(null);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function clearConnection(): void {
    if (connRef.current !== null) connRef.current.value = "";
  }

  function formOf(): DatastoreForm {
    switch (kind) {
      case "file":
        return { kind, path };
      case "s3":
        return { kind, bucket, prefix, region, endpoint, forcePathStyle };
      case "github":
        return { kind, repo, directory, branch };
      case "postgres":
        return pgMode === "server-env"
          ? { kind, mode: "server-env" }
          : { kind, mode: "connection", connectionString: connRef.current?.value ?? "" };
      case "temp":
        return { kind };
    }
  }

  function reset(): void {
    setName("");
    setPath("");
    setBucket("");
    setPrefix("");
    setRegion("");
    setEndpoint("");
    setForcePathStyle(false);
    setRepo("");
    setDirectory("");
    setBranch("");
  }

  async function onSubmit(e: FormEvent): Promise<void> {
    e.preventDefault();
    if (adding) return;
    setError(null);
    const built = toStoreUrl(formOf());
    // The secret leaves the input before anything else can happen: it now
    // lives only in this call's locals.
    clearConnection();
    if (name.trim() === "") {
      setError("Name is required.");
      return;
    }
    if (!built.ok) {
      setError("missing" in built ? `${built.missing} is required.` : built.invalid);
      return;
    }
    setAdding(true);
    try {
      const r = await createDatastore(props.request, { name: name.trim(), store: built.store });
      if (r.ok) {
        reset();
        props.onAdded();
      } else {
        setError(r.text);
      }
    } finally {
      setAdding(false);
      clearConnection();
    }
  }

  return (
    <form className="flex flex-col gap-2 rounded border border-zinc-200 p-3" onSubmit={(e) => void onSubmit(e)} aria-label="Add datastore" noValidate>
      <p className="text-[12px] font-semibold text-zinc-900">Add datastore</p>
      <div className="flex flex-wrap items-end gap-2">
        <TextField id="dm-datastore-name" label="Name" value={name} onChange={setName} disabled={adding} />
        <div>
          <label htmlFor="dm-datastore-kind" className={LABEL}>
            Kind
          </label>
          <select
            id="dm-datastore-kind"
            className={`mt-1 ${FIELD}`}
            value={kind}
            disabled={adding}
            onChange={(e) => {
              if (isFormKind(e.target.value)) {
                clearConnection();
                setKind(e.target.value);
              }
            }}
          >
            {DATASTORE_FORM_KINDS.map((k) => (
              <option key={k.kind} value={k.kind}>
                {k.label}
              </option>
            ))}
          </select>
        </div>
      </div>

      {kind === "file" ? (
        <div className="flex flex-wrap items-end gap-2" data-dm-datastore-fields="file">
          <TextField id="dm-datastore-path" label="Folder path" value={path} onChange={setPath} placeholder="/srv/docs" disabled={adding} />
          <p className={`w-full ${HINT}`}>A folder on the server. A relative path is resolved beside the server&apos;s config file.</p>
        </div>
      ) : null}

      {kind === "s3" ? (
        <div className="flex flex-wrap items-end gap-2" data-dm-datastore-fields="s3">
          <TextField id="dm-datastore-bucket" label="Bucket" value={bucket} onChange={setBucket} disabled={adding} />
          <TextField id="dm-datastore-prefix" label="Prefix (optional)" value={prefix} onChange={setPrefix} disabled={adding} />
          <TextField id="dm-datastore-region" label="Region (optional)" value={region} onChange={setRegion} placeholder="us-east-1" disabled={adding} />
          <TextField
            id="dm-datastore-endpoint"
            label="Endpoint (optional)"
            value={endpoint}
            onChange={setEndpoint}
            placeholder="https://s3.example.com"
            disabled={adding}
          />
          <label className="flex items-center gap-1.5 text-[12px] text-zinc-700">
            <input type="checkbox" checked={forcePathStyle} disabled={adding} onChange={(e) => setForcePathStyle(e.target.checked)} />
            Path-style addressing
          </label>
          <p className={`w-full ${HINT}`}>S3 credentials come from the server&apos;s environment, never from this form.</p>
        </div>
      ) : null}

      {kind === "github" ? (
        <div className="flex flex-wrap items-end gap-2" data-dm-datastore-fields="github">
          <TextField id="dm-datastore-repo" label="Repository" value={repo} onChange={setRepo} placeholder="owner/repo" disabled={adding} />
          <TextField id="dm-datastore-dir" label="Directory (optional)" value={directory} onChange={setDirectory} disabled={adding} />
          <TextField id="dm-datastore-branch" label="Branch (optional)" value={branch} onChange={setBranch} placeholder="main" disabled={adding} />
          <p className={`w-full ${HINT}`}>
            The GitHub token comes from the server&apos;s environment (<code>DRAFTMESH_GITHUB_TOKEN</code>, else{" "}
            <code>GITHUB_TOKEN</code>), never from this form. GitHub Enterprise and a per-store token variable are set in{" "}
            <code>draftmesh.config.yml</code>.
          </p>
        </div>
      ) : null}

      {kind === "postgres" ? (
        <div className="flex flex-col gap-2" data-dm-datastore-fields="postgres">
          <fieldset className="flex flex-wrap gap-3 text-[12px] text-zinc-700">
            <legend className="sr-only">Postgres connection</legend>
            <label className="flex items-center gap-1.5">
              <input
                type="radio"
                name="dm-datastore-pg-mode"
                checked={pgMode === "connection"}
                disabled={adding}
                onChange={() => {
                  clearConnection();
                  setPgMode("connection");
                }}
              />
              Type a connection string
            </label>
            <label className="flex items-center gap-1.5">
              <input
                type="radio"
                name="dm-datastore-pg-mode"
                checked={pgMode === "server-env"}
                disabled={adding}
                onChange={() => {
                  clearConnection();
                  setPgMode("server-env");
                }}
              />
              Use the server&apos;s DRAFTMESH_POSTGRES_URL
            </label>
          </fieldset>
          {pgMode === "connection" ? (
            <div>
              <label htmlFor="dm-datastore-pg-conn" className={LABEL}>
                Connection string
              </label>
              <input
                id="dm-datastore-pg-conn"
                ref={connRef}
                type="password"
                autoComplete="off"
                spellCheck={false}
                placeholder="postgres://user:password@host/db"
                disabled={adding}
                className={`mt-1 w-full max-w-md ${FIELD}`}
              />
              <p className={`mt-1 ${HINT}`}>
                The connection string is stored on the server and is never shown again.
              </p>
            </div>
          ) : (
            <p className={HINT}>The server reads the connection string from its own environment.</p>
          )}
        </div>
      ) : null}

      {kind === "temp" ? (
        <p className={HINT} data-dm-datastore-fields="temp">
          Held in memory: what is saved there is lost when the server stops.
        </p>
      ) : null}

      <div>
        <button type="submit" className={PRIMARY} disabled={adding}>
          {adding ? "Adding…" : "Add datastore"}
        </button>
      </div>
      {error !== null ? (
        <p role="alert" className={ERROR} data-dm-datastore-add-error="">
          {error}
        </p>
      ) : null}
    </form>
  );
}

export function DatastoresBlock(props: { request: DaemonRequest; caller: InstanceCaller }): JSX.Element {
  const { request, caller } = props;
  // Fail closed: owner controls only for a resolved, enabled owner.
  const owner = isOwner(caller);
  const [list, setList] = useState<ListState>({ status: "loading" });
  const [loadKey, setLoadKey] = useState(0);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [rowError, setRowError] = useState<Record<string, string>>({});

  useEffect(() => {
    let live = true;
    void listDatastores(request).then((r) => {
      if (!live) return;
      setList(r.ok ? { status: "ready", datastores: r.value.datastores, manageable: r.value.manageable } : { status: "error", text: r.text });
    });
    return () => {
      live = false;
    };
  }, [request, loadKey]);

  async function onRemove(d: DatastoreJson): Promise<void> {
    setBusy(d.id);
    setRowError((m) => {
      const next = { ...m };
      delete next[d.id];
      return next;
    });
    try {
      const r = await removeDatastore(request, d.id);
      if (r.ok) {
        setConfirmRemove(null);
        setLoadKey((n) => n + 1);
      } else {
        setRowError((m) => ({ ...m, [d.id]: r.text }));
      }
    } finally {
      setBusy(null);
    }
  }

  const manageable = list.status === "ready" && list.manageable;
  const canManage = owner && manageable;

  return (
    <div className="flex flex-col gap-3" data-dm-datastores="">
      <div>
        <h3 className="text-[13px] font-semibold text-zinc-900 dark:text-zinc-100">Datastores</h3>
        <p className="mt-1 text-[12px] text-zinc-600 dark:text-zinc-400">Where a new workspace can be created.</p>
      </div>

      {list.status === "loading" ? <p className="text-[12px] text-zinc-500">Loading…</p> : null}
      {list.status === "error" ? (
        <div className="flex items-center gap-2">
          <p role="alert" className={ERROR}>
            {list.text}
          </p>
          <button type="button" className={BUTTON} onClick={() => setLoadKey((n) => n + 1)}>
            Retry
          </button>
        </div>
      ) : null}

      {list.status === "ready" ? (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm" aria-label="Datastores">
            <thead>
              <tr className="border-b border-zinc-200 text-xs uppercase text-zinc-500 dark:border-zinc-700">
                <th scope="col" className="py-2 pr-3 font-medium">Name</th>
                <th scope="col" className="py-2 pr-3 font-medium">Store</th>
                <th scope="col" className="py-2 pr-3 font-medium">Location</th>
                <th scope="col" className="py-2 pr-3 font-medium">Saved</th>
                {canManage ? (
                  <th scope="col" className="py-2 font-medium">
                    <span className="sr-only">Actions</span>
                  </th>
                ) : null}
              </tr>
            </thead>
            <tbody>
              {list.datastores.map((d) => {
                const pending = busy === d.id;
                const err = rowError[d.id];
                return (
                  <tr key={d.id} data-dm-datastore-row={d.id} className="border-b border-zinc-100 align-top dark:border-zinc-800">
                    <td className="py-2 pr-3 font-medium text-zinc-900 dark:text-zinc-100">{d.name}</td>
                    <td className="py-2 pr-3">{KIND_LABEL[d.kind]}</td>
                    <td className="break-all py-2 pr-3 text-zinc-600 dark:text-zinc-400">{d.label !== "" ? d.label : "—"}</td>
                    <td className="py-2 pr-3">{d.durable ? "Yes" : "No, lost on restart"}</td>
                    {canManage ? (
                      <td className="py-2 text-[12px]">
                        {d.builtin ? null : confirmRemove === d.id ? (
                          <span className="flex flex-wrap items-center gap-2" role="group" aria-label={`Confirm removing ${d.name}`}>
                            <span className="text-zinc-700">
                              Remove {d.name}? Workspaces already created on it keep working.
                            </span>
                            <button type="button" className={PRIMARY} disabled={pending} onClick={() => void onRemove(d)}>
                              Remove
                            </button>
                            <button type="button" className={BUTTON} disabled={pending} onClick={() => setConfirmRemove(null)}>
                              Cancel
                            </button>
                          </span>
                        ) : (
                          <button type="button" className={BUTTON} disabled={pending} aria-label={`Remove ${d.name}`} onClick={() => setConfirmRemove(d.id)}>
                            Remove
                          </button>
                        )}
                        {err !== undefined ? (
                          <p role="alert" className={`mt-1 ${ERROR}`}>
                            {err}
                          </p>
                        ) : null}
                      </td>
                    ) : null}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : null}

      {list.status === "ready" && !list.manageable ? (
        <p className="text-[12px] text-zinc-600" data-dm-datastores-off="">
          {DATASTORES_OFF_NOTICE}
        </p>
      ) : null}

      {canManage ? <AddDatastoreForm request={request} onAdded={() => setLoadKey((n) => n + 1)} /> : null}
    </div>
  );
}
