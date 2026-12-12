// WorkspacePickerModal — the workspace SWITCHER (epic #406, Phase 2).
//
// Phase 1 left this a modal that did two jobs at once: pick a workspace, and
// administer the list of them. Phase 2 keeps only the first. What you see now
// is a 400px popover anchored under the header's workspace button, holding a
// search field, a "Recent" group, and every workspace by name with when you
// last opened it. It shows no kind word and no kind filter chips; a
// workspace's kind shows in its landing page header — the switcher only switches.
//
// A popover, not a scrimmed modal: changing workspace is a navigation, not a
// decision, and dimming the whole document to make it overstates the act.
// Escape and an outside click both dismiss; focus lands in the search field
// and is restored to the opener on the way out; Tab still cycles within.
//
// Contents, top to bottom:
// - The search field (the head — there is no title bar and no close button).
// - WorkspaceList: ONE `role="listbox" aria-label="Workspaces"` with three
//   groups (Recent · All workspaces · N · Limited access). That listbox name
//   is a contract — `shell-test-utils.ts`'s openWorkspacePicker() resolves it
//   and 61 test files go through that helper.
// - A "New workspace" form (ADR-018), shown when `cloudCreateVisible`. It
//   offers the four choosable kinds — project, skill, dashboard, prototype —
//   and, when the server has more than the built-in datastore, a "Store in"
//   select. The datastore list is fetched on the form's first focus (create
//   mode focuses it at once), never when the switcher merely opens.
//
// Copy rules match the rest of the workspace surfaces: daemon envelope
// messages render VERBATIM, never masked or re-derived.

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent,
} from "react";
import { isTextDocPath, type WorkspaceKind } from "@draftmesh/contracts";
import type { CloudWorkspaceCreator } from "../workspaces/cloud-workspace-create";
import type { DatastoreJson } from "../settings/datastores-api";
import type { ListFailure } from "../workspaces/list-failure";
import type { WorkspacesStore } from "../workspaces/workspaces-store";
import { useWorkspaces } from "../workspaces/use-workspaces";
import type { DocCreator } from "../workspaces/doc-create";
import { scaffoldDocsFor } from "../workspaces/workspace-scaffold";
import { KIND_CARDS } from "../workspaces/workspace-kind-view";
import { workspaceDisplayName } from "../workspaces/workspace-label";
import { readRecentWorkspaces } from "../workspaces/recent-workspaces";
import { WorkspaceList } from "./workspace-list";
import { ListErrorView } from "./workspace-screens";

const FOCUSABLE_SELECTORS =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

function getFocusable(container: HTMLElement): HTMLElement[] {
  // `[hidden]` elements are filtered out: the cloud "New workspace" form drives
  // a hidden <input type="file"> from a styled button, and that input matches
  // `input:not([disabled])` — without this it would join the Tab cycle as an
  // invisible stop.
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTORS)).filter(
    (el) => !el.hasAttribute("hidden")
  );
}

/** User-facing text for a create failure. Envelope messages verbatim. */
function failureMessage(failure: ListFailure): string {
  if (failure.kind === "envelope") return failure.envelope.message;
  if (failure.kind === "malformed-response") return "DraftMesh returned an unexpected response.";
  return "Can’t reach DraftMesh right now.";
}

/**
 * A create refusal. `bad_request` carries its reason in `detail` (an unknown
 * datastore says "That datastore no longer exists; pick another."), so that
 * sentence wins over the code's generic message; anything else is verbatim.
 */
function createFailureMessage(failure: ListFailure): string {
  if (failure.kind === "envelope" && failure.envelope.code === "bad_request") {
    const detail = failure.envelope.detail;
    if (typeof detail === "string" && detail !== "") return detail;
  }
  return failureMessage(failure);
}

/** The datastore picked when nothing else is: the built-in one. */
const DEFAULT_DATASTORE = "default";

function defaultDatastoreOf(list: readonly DatastoreJson[] | null): string {
  return list?.find((d) => d.builtin)?.id ?? DEFAULT_DATASTORE;
}

/**
 * Issue #257 (D3): the four-card kind chooser of "New workspace". Each card says what the kind is
 * for in one line and exactly what it will write — a person should never have
 * to create one to find out. `null` is a real, selectable answer ("Not
 * chosen"), because choosing Project is a decision and postponing it is
 * another (D1).
 */
function KindChooser(props: {
  value: WorkspaceKind | null;
  onChange: (kind: WorkspaceKind | null) => void;
  disabled?: boolean;
  /** Browser creation describes kinds in user terms and omits scaffold filenames. */
  showCreates?: boolean;
  /** The chooser's accessible group name. */
  label: string;
}): JSX.Element {
  return (
    <div role="group" aria-label={props.label}>
      <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
        Kind
      </span>
      <div className="mt-1.5 grid grid-cols-2 gap-1.5">
        {KIND_CARDS.map((card) => {
          const pressed = props.value === card.kind;
          return (
            <button
              key={card.kind}
              type="button"
              aria-pressed={pressed}
              disabled={props.disabled === true}
              onClick={() => props.onChange(pressed ? null : card.kind)}
              className={`rounded-lg border p-2 text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:opacity-60 ${
                pressed
                  ? "border-accent bg-accent-100"
                  : "border-zinc-200 bg-white hover:border-zinc-300 hover:bg-zinc-50"
              }`}
            >
              <span className="flex items-center gap-1.5 text-[12px] font-semibold text-zinc-800">
                <span aria-hidden="true">{card.glyph}</span>
                {card.label}
              </span>
              <span className="mt-1 block text-[11px] leading-snug text-zinc-500">
                {card.description}
              </span>
              {props.showCreates === false ? null : (
                <span className="mt-1 block text-[10px] text-zinc-400">{card.creates}</span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** One file the folder picker selected that we will actually upload. */
export interface SeedUpload {
  file: File;
  /** Workspace-relative document path (the top-level folder segment stripped). */
  docPath: string;
}

/**
 * Upper bound on documents seeded from one folder pick. Browsers hand back the
 * entire folder tree; without a cap a pick of a large vault turns into
 * thousands of sequential PUTs. Files past the cap are dropped (in pick order)
 * and the count is surfaced in the picker summary.
 */
export const MAX_SEED_UPLOADS = 100;

/**
 * Turn a folder-picker FileList into the set of documents to upload.
 *
 * Browsers hand back every descendant file with a `webkitRelativePath` rooted
 * at the chosen folder (`notes/sub/a.md` for a folder named `notes`). We strip
 * that top-level segment — uploading `notes/a.md` from folder `notes` creates
 * doc `a.md` — then keep only files whose remaining path has no dot-prefixed
 * segment (`.git/`, `.obsidian/`, and friends are never seeded) and is in the
 * sync scope. Scope comes from contracts' `isTextDocPath` ({.md, .html, .json},
 * extension case-insensitive) rather than a local extension list,
 * so the seed set can never drift from what the wire actually accepts.
 */
export function planSeedUploads(files: readonly File[]): {
  topFolder: string;
  uploads: SeedUpload[];
  /** In-scope files dropped because the pick exceeded MAX_SEED_UPLOADS. */
  skippedOverLimit: number;
} {
  const firstRelative = files[0]?.webkitRelativePath ?? "";
  const topFolder = firstRelative.includes("/") ? firstRelative.split("/")[0]! : "";

  const uploads: SeedUpload[] = [];
  let skippedOverLimit = 0;
  for (const file of files) {
    const relative = file.webkitRelativePath !== "" ? file.webkitRelativePath : file.name;
    const segments = relative.split("/");
    // Strip the chosen folder's own segment (only when it IS that folder's).
    if (segments.length > 1 && segments[0] === topFolder) segments.shift();
    if (segments.length === 0) continue;
    if (segments.some((segment) => segment === "" || segment.startsWith("."))) continue;
    const docPath = segments.join("/");
    if (!isTextDocPath(docPath)) continue;
    if (uploads.length >= MAX_SEED_UPLOADS) {
      skippedOverLimit++;
      continue;
    }
    uploads.push({ file, docPath });
  }
  return { topFolder, uploads, skippedOverLimit };
}

/**
 * The cloud host's "New workspace" form (ADR-018). Creates an owned workspace
 * in the account, optionally seeded from a folder the user picks in the
 * browser.
 *
 * The seed folder is a browser file-picker selection, NOT a path: browsers
 * never expose the real filesystem location, which is why the "sync to this
 * folder on my computer" hint is a separate, hand-typed field.
 *
 * Failure handling is per-file: one document's save failing never aborts the
 * rest, and the whole list of failures is shown (envelope messages verbatim)
 * with the modal left open. The workspace itself was created either way, so
 * Done still selects it.
 */
function CreateCloudWorkspaceSection(props: {
  creator: CloudWorkspaceCreator;
  /**
   * Issue #257: writes the kind's scaffold documents into the new workspace
   * (D3). Optional — with no creator wired the workspace is still created
   * with its kind, it just starts empty.
   */
  docCreator?: DocCreator;
  /** Resolves once the new workspace should be adopted: reload, select, close. */
  onCreated: (ws: string) => void;
  /** Issue #531: the whole dialog is this form — drop the divider above it. */
  standalone?: boolean;
  /**
   * The server's named datastores (Settings → Storage); null when the list
   * can't be read. Called on the form's first focus. Absent: no "Store in".
   */
  listDatastores?: () => Promise<DatastoreJson[] | null>;
}): JSX.Element {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const { listDatastores } = props;
  // Lazy: the first focus inside the form asks for the list; a bump re-asks.
  const [datastoresWanted, setDatastoresWanted] = useState(0);
  const [datastores, setDatastores] = useState<DatastoreJson[] | null>(null);
  const [datastore, setDatastore] = useState<string>(DEFAULT_DATASTORE);

  useEffect(() => {
    if (datastoresWanted === 0 || listDatastores === undefined) return;
    let live = true;
    void listDatastores()
      .catch(() => null)
      .then((list) => {
        if (!live) return;
        // A failed re-read keeps the list and the pick already shown: dropping them would hide the
        // select and send a retried create to the default store without saying so.
        if (list === null) return;
        setDatastores(list);
        // A pick the fresh list no longer holds falls back to the built-in.
        setDatastore((current) => (list.some((d) => d.id === current) ? current : defaultDatastoreOf(list)));
      });
    return () => {
      live = false;
    };
  }, [datastoresWanted, listDatastores]);

  const showDatastores = datastores !== null && datastores.length > 1;

  const [name, setName] = useState("");
  // Whether the user has typed in the name field. The folder picker only
  // auto-fills an UNTOUCHED name — a name typed then cleared stays the user's.
  const [nameTouched, setNameTouched] = useState(false);
  const [picked, setPicked] = useState<ReturnType<typeof planSeedUploads> | null>(null);
  const [pending, setPending] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [createError, setCreateError] = useState<string | null>(null);
  const [failures, setFailures] = useState<Array<{ docPath: string; message: string }>>([]);
  const [createdWs, setCreatedWs] = useState<string | null>(null);
  // Project is the normal workspace shape. The specialized kinds remain
  // available, but they no longer make every person answer a technical
  // taxonomy question before creating an ordinary workspace (#596).
  const [kind, setKind] = useState<WorkspaceKind | null>("project");

  function handleFilesPicked(fileList: FileList | null): void {
    const files = fileList === null ? [] : Array.from(fileList);
    if (files.length === 0) return;
    const plan = planSeedUploads(files);
    setPicked(plan);
    if (!nameTouched && plan.topFolder !== "") setName(plan.topFolder);
  }

  async function handleCreate(): Promise<void> {
    const trimmedName = name.trim();
    if (pending || trimmedName === "") return;
    setPending(true);
    setCreateError(null);
    setFailures([]);
    setProgress(null);

    // Issue #257: the create body carries the kind directly — no follow-up
    // PATCH to fail halfway.
    const options: { kind?: WorkspaceKind; datastore?: string } = kind === null ? {} : { kind };
    const chosenDatastore = showDatastores && datastore !== defaultDatastoreOf(datastores) ? datastore : null;
    if (chosenDatastore !== null) options.datastore = chosenDatastore;
    // A browser cannot select a future local filesystem destination. Cloud
    // creation therefore never sends originPath; local folders are added from
    // the local app where the filesystem actually exists (#596).
    const created = await props.creator.create(trimmedName, undefined, options);
    if (!created.ok) {
      setPending(false);
      setCreateError(createFailureMessage(created.failure));
      // The chosen datastore may have been removed meanwhile: re-read the list.
      if (chosenDatastore !== null) setDatastoresWanted((n) => n + 1);
      return;
    }

    const ws = created.workspace.ws;
    setCreatedWs(ws);

    const collected: Array<{ docPath: string; message: string }> = [];

    // The kind's scaffold, written as ORDINARY document creates (D3) —
    // first, so a dashboard's data.json exists before anything can open the
    // page, and before the seeded folder's own documents land on top. A path
    // the seed also carries is left to the seed: `name-taken` is not a
    // failure here, it is a document that already exists.
    if (props.docCreator !== undefined) {
      for (const doc of scaffoldDocsFor(kind, trimmedName)) {
        const outcome = await props.docCreator.createDoc(ws, doc.path, doc.content);
        if (outcome.kind === "failed") {
          collected.push({ docPath: doc.path, message: failureMessage(outcome.failure) });
        }
      }
    }

    const uploads = picked?.uploads ?? [];
    for (let i = 0; i < uploads.length; i++) {
      const upload = uploads[i]!;
      setProgress({ done: i, total: uploads.length });
      let content: string;
      try {
        content = await upload.file.text();
      } catch {
        // Unreadable file (permission revoked, file moved since the pick):
        // record it like any other per-file failure and keep going.
        collected.push({ docPath: upload.docPath, message: "Could not read this file." });
        continue;
      }
      const result = await props.creator.uploadDoc(ws, upload.docPath, content);
      if (!result.ok) {
        collected.push({ docPath: upload.docPath, message: failureMessage(result.failure) });
      }
    }
    setProgress(null);

    if (collected.length === 0) {
      // Success closes the modal on the caller's side; `pending` is left true
      // so the form can't be resubmitted in the frame before it unmounts.
      props.onCreated(ws);
      return;
    }
    setPending(false);
    setFailures(collected);
  }

  const pickedSummary =
    picked === null
      ? null
      : `${picked.uploads.length} document${picked.uploads.length === 1 ? "" : "s"} from ${
          picked.topFolder === "" ? "the selected folder" : picked.topFolder
        }${
          picked.skippedOverLimit > 0
            ? ` (first ${MAX_SEED_UPLOADS} of ${picked.uploads.length + picked.skippedOverLimit} — upload limit is ${MAX_SEED_UPLOADS})`
            : ""
        }`;

  return (
    <div
      className={props.standalone === true ? "px-1 pt-3" : "mt-3 border-t border-zinc-200 px-1 pt-3"}
      onFocusCapture={() => {
        if (datastoresWanted === 0 && listDatastores !== undefined) setDatastoresWanted(1);
      }}
    >
      <p className="dm-section-label">
        New workspace
      </p>

      <div className="mt-2 flex flex-col gap-2">
        <input
          type="text"
          value={name}
          aria-label="Workspace name"
          placeholder="Workspace name"
          disabled={pending}
          onChange={(e) => {
            setNameTouched(true);
            setName(e.target.value);
          }}
          className="min-w-0 rounded-md border border-zinc-300 bg-white px-2 py-1.5 text-[12px] text-zinc-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:opacity-60"
        />

        <div className="rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2">
          <p className="text-[12px] font-semibold text-zinc-800">Project</p>
          <p className="mt-0.5 text-[11px] text-zinc-500">Documents and folders for a project. This is the default.</p>
          <details className="mt-2">
            <summary className="cursor-pointer text-[12px] font-medium text-zinc-700">More workspace types</summary>
            <div className="mt-2">
              <KindChooser
                label="Workspace type"
                value={kind}
                onChange={setKind}
                disabled={pending}
                showCreates={false}
              />
            </div>
          </details>
        </div>

        {showDatastores && datastores !== null ? (
          <label className="flex items-center gap-2 text-[12px] text-zinc-700">
            <span className="shrink-0 font-medium">Store in</span>
            <select
              value={datastore}
              disabled={pending}
              onChange={(e) => setDatastore(e.target.value)}
              className="min-w-0 flex-1 rounded-md border border-zinc-300 bg-white px-2 py-1.5 text-[12px] text-zinc-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:opacity-60"
            >
              {datastores.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </select>
          </label>
        ) : null}

        <div className="flex items-center gap-2">
          {/* Hidden real input — the styled button is the affordance. `hidden`
              also keeps it out of the dialog's Tab cycle (see getFocusable). */}
          <input
            ref={fileInputRef}
            type="file"
            hidden
            multiple
            aria-hidden="true"
            tabIndex={-1}
            data-testid="cloud-workspace-folder-input"
            // `webkitdirectory`/`directory` are not in React's typed HTML
            // attributes; spread them so the folder-picking behaviour survives
            // without an `any` on the element.
            {...({ webkitdirectory: "", directory: "" } as Record<string, string>)}
            onChange={(e) => handleFilesPicked(e.target.files)}
          />
          <button
            type="button"
            disabled={pending}
            onClick={() => fileInputRef.current?.click()}
            className="shrink-0 rounded-md border border-zinc-300 bg-white px-3 py-1.5 text-[12px] font-medium text-zinc-700 hover:bg-zinc-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 focus-visible:ring-offset-2 disabled:opacity-60"
          >
            Choose folder…
          </button>
          {pickedSummary !== null ? (
            <p className="min-w-0 truncate text-[11px] text-zinc-500">{pickedSummary}</p>
          ) : null}
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            // Once some files failed, the workspace EXISTS — a second Create
            // would mint a duplicate rather than retry the failed uploads, so
            // Done is the only exit from that state.
            disabled={pending || name.trim() === "" || failures.length > 0}
            onClick={() => {
              void handleCreate();
            }}
            className="shrink-0 rounded-md dm-btn-primary px-3 py-1.5 text-[12px] font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 focus-visible:ring-offset-2 disabled:opacity-60"
          >
            {pending ? "Creating…" : "Create"}
          </button>
          {progress !== null ? (
            <p role="status" aria-live="polite" className="text-[11px] text-zinc-500">
              {`Uploading ${progress.done + 1} of ${progress.total}…`}
            </p>
          ) : null}
        </div>
      </div>

      {createError !== null ? (
        <div role="alert" className="mt-2">
          <p className="text-[11px] text-red-600">{createError}</p>
        </div>
      ) : null}

      {failures.length > 0 ? (
        <div role="alert" className="mt-2">
          <p className="text-[11px] text-red-600">
            {`${failures.length} file${failures.length === 1 ? "" : "s"} could not be uploaded.`}
          </p>
          <ul aria-label="Files that could not be uploaded" className="mt-1 space-y-0.5">
            {failures.map((failure) => (
              <li key={failure.docPath} className="text-[11px] text-red-600">
                {`${failure.docPath}: ${failure.message}`}
              </li>
            ))}
          </ul>
          <button
            type="button"
            onClick={() => {
              // The workspace was created regardless of the per-file failures —
              // adopt it just as the clean path does.
              if (createdWs !== null) props.onCreated(createdWs);
            }}
            className="mt-2 rounded-md dm-btn-primary px-3 py-1.5 text-[12px] font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 focus-visible:ring-offset-2"
          >
            Done
          </button>
        </div>
      ) : null}
    </div>
  );
}

export interface WorkspacePickerModalProps {
  workspacesStore: WorkspacesStore;
  selectedWs: string | null;
  /** ADR-018: the create + seed wire. */
  cloudCreator: CloudWorkspaceCreator;
  /**
   * Issue #257: writes a kind's scaffold documents (D3) into a workspace this
   * modal just created. Optional — without it a new skill or
   * dashboard is still created with its kind, it just starts empty.
   */
  docCreator?: DocCreator;
  onSelectWs: (ws: string) => void;
  /** False while the caller's identity is unresolved or signed out: no create form. */
  cloudCreateVisible?: boolean;
  /**
   * The server's named datastores for the create form's "Store in" select;
   * null when unreadable. Called lazily, on the form's first focus.
   */
  listDatastores?: () => Promise<DatastoreJson[] | null>;
  onClose: () => void;
  /**
   * #406 Phase 2: how many things in the CURRENTLY OPEN workspace are waiting
   * on this viewer — the inbox sweep's count, which the shell owns. Rides the
   * current row as a "N waiting" chip and nothing else: the sweep is one
   * workspace at a time, so a count for a row you are not in does not exist.
   * Omitted (or 0) renders no chip.
   */
  waitingCount?: number;
  /**
   * Issue #531: which job the dialog was opened for. `"switch"` (the default)
   * is the header switcher; `"create"` is a "Create a workspace" action, and
   * opens a dialog NAMED for it — "New workspace" — holding only the create
   * form, with focus in the name field.
   */
  mode?: "switch" | "create";
}

export function WorkspacePickerModal(props: WorkspacePickerModalProps): JSX.Element {
  const { workspacesStore, onSelectWs, onClose } = props;
  const workspacesState = useWorkspaces(workspacesStore);
  const createMode = props.mode === "create";

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  const [query, setQuery] = useState("");

  /**
   * The browser's recently-opened records. Read ONCE per mount: the switcher
   * is short-lived, and re-reading storage on every keystroke of the search
   * field would buy nothing. `readRecentWorkspaces` never throws.
   */
  const [recent] = useState(() => readRecentWorkspaces());
  const [now] = useState(() => Date.now());

  // Remember the opener for the lifetime of this mounted modal. Switching
  // from picker mode to create mode reuses the component, so mode changes must
  // not replace this with whichever field happened to be focused inside it.
  useEffect(() => {
    previousFocusRef.current = document.activeElement as HTMLElement | null;
    return () => {
      previousFocusRef.current?.focus();
    };
  }, []);

  // Focus management: create mode goes to the workspace name; every other
  // entry point focuses search. This deliberately reruns when the mounted
  // modal changes mode.
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      if (createMode) {
        dialogRef.current
          ?.querySelector<HTMLInputElement>('input[aria-label="Workspace name"]')
          ?.focus();
      } else {
        searchRef.current?.focus();
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [createMode]);

  // Escape belongs to the open popover, even when the browser has parked
  // focus on <body> after a click on non-interactive copy (issue #684). A
  // document listener also covers that focusless state; nested dialogs can
  // still keep Escape for themselves by stopping the bubbling key event.
  useEffect(() => {
    function handleDocumentKeyDown(e: globalThis.KeyboardEvent): void {
      if (e.key !== "Escape") return;
      e.preventDefault();
      onClose();
    }
    document.addEventListener("keydown", handleDocumentKeyDown);
    return () => document.removeEventListener("keydown", handleDocumentKeyDown);
  }, [onClose]);

  const handleKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>) => {
      if (e.key === "Tab") {
        const dialog = dialogRef.current;
        if (!dialog) return;
        const focusable = getFocusable(dialog);
        if (focusable.length === 0) return;
        const first = focusable[0]!;
        const last = focusable[focusable.length - 1]!;
        if (e.shiftKey) {
          if (document.activeElement === first || document.activeElement === dialog) {
            e.preventDefault();
            last.focus();
          }
        } else {
          if (document.activeElement === last) {
            e.preventDefault();
            first.focus();
          }
        }
      }
    },
    []
  );

  function handleDialogMouseDown(e: MouseEvent<HTMLDivElement>): void {
    const target = e.target;
    if (!(target instanceof Element)) return;
    // Keep the browser's normal focus behavior for controls and their labels.
    if (target.closest(`${FOCUSABLE_SELECTORS}, label`) !== null) return;
    // A press on a heading or hint should leave focus inside the aria-modal
    // popover rather than dropping it to <body>.
    e.preventDefault();
    dialogRef.current?.focus();
  }

  function handleBackdropClick(e: MouseEvent<HTMLDivElement>): void {
    if (e.target === e.currentTarget) {
      onClose();
    }
  }

  /** Row selection: select the workspace, then close — picking is why we're here. */
  function handleSelectWs(ws: string): void {
    onSelectWs(ws);
    onClose();
  }

  /**
   * A cloud workspace was created (and seeded, if a folder was picked). Reload
   * the local list first — the header names the selected workspace from that
   * list, so selecting an id it has never seen would leave the button blank.
   */
  async function handleCloudCreated(ws: string): Promise<void> {
    await workspacesStore.load();
    handleSelectWs(ws);
  }

  /**
   * The search field filters by NAME substring, case-insensitively — the one
   * thing a person types into a switcher. It filters the rows, not the
   * grouping: a recent workspace that matches stays in "Recent".
   */
  const needle = query.trim().toLowerCase();
  const visibleWorkspaces =
    workspacesState.status === "loaded"
      ? needle === ""
        ? workspacesState.workspaces
        : workspacesState.workspaces.filter((w) =>
            workspaceDisplayName(w).toLowerCase().includes(needle)
          )
      : [];

  function createSection(standalone: boolean): JSX.Element {
    return (
      <div className="px-2.5">
        <CreateCloudWorkspaceSection
          creator={props.cloudCreator}
          {...(props.docCreator !== undefined ? { docCreator: props.docCreator } : {})}
          onCreated={(ws) => {
            void handleCloudCreated(ws);
          }}
          standalone={standalone}
          {...(props.listDatastores !== undefined ? { listDatastores: props.listDatastores } : {})}
        />
      </div>
    );
  }

  let listContent: JSX.Element;
  if (workspacesState.status === "loading") {
    listContent = (
      <div role="status" aria-live="polite" aria-busy="true" className="px-3.5 py-4">
        <p className="text-sm text-zinc-500">Loading workspaces…</p>
      </div>
    );
  } else if (workspacesState.status === "failed") {
    listContent = (
      <div className="px-2.5 py-2">
        <ListErrorView
          failure={workspacesState.failure}
          onRetry={() => void workspacesStore.load()}
        />
      </div>
    );
  } else if (workspacesState.workspaces.length === 0) {
    listContent = (
      <p role="status" className="px-3.5 py-4 text-sm text-zinc-500">
        No workspaces in your list yet.
      </p>
    );
  } else if (visibleWorkspaces.length === 0) {
    listContent = (
      <p role="status" className="px-3.5 py-4 text-sm text-zinc-500">
        No workspaces match that search.
      </p>
    );
  } else {
    listContent = (
      <WorkspaceList
        workspaces={visibleWorkspaces}
        selectedWs={props.selectedWs}
        onSelectWs={handleSelectWs}
        recent={recent}
        now={now}
        // "All workspaces · N" names the REGISTRY, not the search result —
        // `visibleWorkspaces` above is already filtered by the search field,
        // and a heading that counted it would drop to "· 1" beside a single
        // match and quietly agree that one is all there is.
        totalCount={workspacesState.workspaces.length}
        {...(props.waitingCount !== undefined ? { waitingCount: props.waitingCount } : {})}
      />
    );
  }

  return (
    /* Backdrop. Transparent rather than a scrim: the switcher is a popover
       anchored under the header's workspace button, not a modal over the app,
       and dimming the whole document to change workspace overstates the act.
       It still catches the outside click that closes it. */
    <div role="presentation" className="fixed inset-0 z-50" onClick={handleBackdropClick}>
      {/* The popover. Board `.pop`: 400px, 16px radius, anchored just below
          the 60px header and roughly under the workspace button. */}
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        // Issue #531: named for the action the person chose. The header
        // switcher keeps "Switch workspace" — tests and help shots pin it.
        aria-label={createMode ? "New workspace" : "Switch workspace"}
        tabIndex={-1}
        data-dm-workspace-switcher
        className="absolute left-2 top-[62px] flex max-h-[calc(100vh-80px)] w-[400px] max-w-[calc(100vw-1rem)] flex-col overflow-hidden rounded-2xl border border-zinc-200 bg-white shadow-xl sm:left-[196px]"
        onKeyDown={handleKeyDown}
        onMouseDown={handleDialogMouseDown}
        // Prevent the backdrop click from firing when clicking inside.
        onClick={(e) => e.stopPropagation()}
      >
        {/* Board `.palin` at 42px: the search field IS the head — there is no
            title bar and no close button, because Escape and an outside click
            are how a popover goes away. Issue #531: a create-mode dialog has
            no switcher in it, so no search field either. */}
        {createMode ? null : (
        <div className="flex h-[42px] shrink-0 items-center gap-2.5 border-b border-zinc-200 px-3.5">
          <svg
            aria-hidden="true"
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            className="shrink-0 text-zinc-400"
          >
            <circle cx="11" cy="11" r="7" />
            <path d="M20 20l-3.5-3.5" />
          </svg>
          <input
            ref={searchRef}
            type="text"
            value={query}
            aria-label="Find a workspace"
            placeholder="Find a workspace…"
            onChange={(e) => setQuery(e.target.value)}
            className="min-w-0 flex-1 bg-transparent text-[13px] text-zinc-900 placeholder:text-zinc-500 focus:outline-none"
          />
        </div>
        )}

        <div className="dm-scroll min-h-0 flex-1 overflow-y-auto pb-1.5">
          {createMode ? createSection(true) : (
          <>
          {listContent}
          {/* ADR-018: creating a workspace on this server. */}
          {props.cloudCreateVisible !== false ? createSection(false) : null}
          </>
          )}
        </div>
      </div>
    </div>
  );
}
