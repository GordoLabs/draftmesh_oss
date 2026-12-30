// NewWorkspaceDialog — the guided "New workspace" flow.
//
// One question per step, in the house dialog shell (new-document-dialog.tsx):
//   Name → Type → Storage → Documents
// Storage is a step only when the server has more than one datastore. Nothing
// reaches the server before the last step's Create.
//
// With `importZip` the same dialog makes the workspace from an exported zip:
//   Zip (and name) → Type → Storage → Import
// The zip is checked in the browser on its step, because a workspace can't be
// deleted: a file the server would refuse must not cost an empty one. The kind
// is asked for because an export doesn't record it.
//
// The current step is held by ID, not index: the datastore list arrives after
// the dialog opens and can shrink after a refused create, so the Storage step
// can appear or vanish while the dialog is open. The last step therefore also
// restates every answer, storage included.
//
// Copy rules match the rest of the workspace surfaces: daemon envelope
// messages render VERBATIM, never masked or re-derived.

import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { isTextDocPath, type WorkspaceKind } from "@draftmesh/contracts";
import type { DatastoreJson } from "../settings/datastores-api";
import type { CloudWorkspaceCreator } from "../workspaces/cloud-workspace-create";
import type { DocCreator } from "../workspaces/doc-create";
import type { ListFailure } from "../workspaces/list-failure";
import { KIND_CARDS, kindGlyph, kindWord } from "../workspaces/workspace-kind-view";
import {
  inspectWorkspaceZip,
  type SkippedImport,
  type WorkspaceZip,
  type WorkspaceZipImporter,
} from "../workspaces/workspace-import";
import { scaffoldDocsFor } from "../workspaces/workspace-scaffold";
import { CANCEL_BUTTON_CLASSES, CONFIRM_BUTTON_CLASSES } from "./workspace-screens";

const FOCUSABLE_SELECTORS =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * The Tab stops, in order. `[hidden]` drops the folder picker's real input,
 * and a radio group is ONE stop (its checked radio), so an unchecked last
 * radio is never mistaken for the end of the cycle.
 */
function getFocusable(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTORS)).filter(
    (el) =>
      !el.hasAttribute("hidden") &&
      !(el instanceof HTMLInputElement && el.type === "radio" && !el.checked)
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

type StepId = "zip" | "name" | "type" | "storage" | "documents";

const STEP_TITLES: Record<StepId, string> = {
  zip: "Choose the exported zip",
  name: "Name your workspace",
  type: "What kind of workspace is it?",
  storage: "Where should its documents be saved?",
  documents: "Add documents",
};

/** One choice on the Type and Storage steps: a card around a native radio. */
function ChoiceCard(props: {
  group: string;
  value: string;
  checked: boolean;
  onChoose: () => void;
  title: string;
  description: string;
  glyph?: string;
}): JSX.Element {
  const id = `${props.group}-${props.value}`;
  return (
    <label
      className={`flex cursor-pointer items-start gap-3 rounded-lg border px-3 py-2.5 focus-within:ring-2 focus-within:ring-zinc-400 ${
        props.checked
          ? "border-accent bg-accent-100"
          : "border-zinc-200 bg-white hover:border-zinc-300 hover:bg-zinc-50"
      }`}
    >
      <input
        type="radio"
        name={props.group}
        value={props.value}
        checked={props.checked}
        onChange={props.onChoose}
        aria-labelledby={`${id}-title`}
        aria-describedby={`${id}-description`}
        className="mt-1 shrink-0"
      />
      <span className="min-w-0">
        <span className="flex items-center gap-1.5 text-[13px] font-semibold text-zinc-800">
          {props.glyph !== undefined ? <span aria-hidden="true">{props.glyph}</span> : null}
          <span id={`${id}-title`}>{props.title}</span>
        </span>
        <span
          id={`${id}-description`}
          className="mt-0.5 block break-words text-[12px] leading-snug text-zinc-500"
        >
          {props.description}
        </span>
      </span>
    </label>
  );
}

function SummaryRow(props: { term: string; value: string }): JSX.Element {
  return (
    <div className="flex gap-3">
      <dt className="w-16 shrink-0 text-zinc-500">{props.term}</dt>
      <dd className="min-w-0 break-words font-medium text-zinc-800">{props.value}</dd>
    </div>
  );
}

/** What the folder pick will upload, or why it uploads nothing. */
function pickedSummaryOf(picked: ReturnType<typeof planSeedUploads>): string {
  const count = picked.uploads.length;
  const folder = picked.topFolder === "" ? "the selected folder" : picked.topFolder;
  if (count === 0) return `Nothing in ${folder} can be uploaded.`;
  const capped =
    picked.skippedOverLimit > 0
      ? ` (first ${MAX_SEED_UPLOADS} of ${count + picked.skippedOverLimit} — upload limit is ${MAX_SEED_UPLOADS})`
      : "";
  return `${count} document${count === 1 ? "" : "s"} from ${folder}${capped}`;
}

function countOf(count: number, noun: string): string {
  return `${count.toLocaleString("en-US")} ${noun}${count === 1 ? "" : "s"}`;
}

/** How an import ended when it needs reading: what was left out, or why nothing landed. */
type ImportReport =
  | { ok: true; imported: number; skipped: SkippedImport[] }
  | { ok: false; message: string };

export interface NewWorkspaceDialogProps {
  /** Present: make the workspace from an exported zip, sent with this. */
  importZip?: WorkspaceZipImporter;
  /** ADR-018: the create + seed wire. */
  creator: CloudWorkspaceCreator;
  /**
   * Issue #257: writes the kind's scaffold documents into the new workspace.
   * Optional — without it the workspace is still created with its kind, it
   * just starts empty.
   */
  docCreator?: DocCreator;
  /**
   * The server's named datastores (Settings → Storage); null when the list
   * can't be read. Called when the dialog opens. Absent: no Storage step.
   */
  listDatastores?: () => Promise<DatastoreJson[] | null>;
  /** The new workspace should be adopted: reload the list, select it, close. */
  onCreated: (ws: string) => void;
  onClose: () => void;
}

/**
 * Failure handling is per-file: one document's save failing never aborts the
 * rest, and the whole list of failures is shown with the dialog left open. The
 * workspace itself exists by then, so Done is the only way on: a second Create
 * would mint a duplicate rather than retry the failed files.
 */
export function NewWorkspaceDialog(props: NewWorkspaceDialogProps): JSX.Element {
  const { importZip, listDatastores, onClose, onCreated } = props;
  const importing = importZip !== undefined;

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const zipInputRef = useRef<HTMLInputElement | null>(null);

  const [chosenStep, setChosenStep] = useState<StepId>(importing ? "zip" : "name");
  const [name, setName] = useState("");
  // Project is the normal workspace shape (#596); one kind is always chosen.
  const [kind, setKind] = useState<WorkspaceKind>("project");
  const [datastores, setDatastores] = useState<DatastoreJson[] | null>(null);
  const [datastore, setDatastore] = useState<string>(DEFAULT_DATASTORE);
  const [datastoreReads, setDatastoreReads] = useState(0);
  const [picked, setPicked] = useState<ReturnType<typeof planSeedUploads> | null>(null);

  const [zip, setZip] = useState<WorkspaceZip | null>(null);
  const [zipError, setZipError] = useState<string | null>(null);
  // Only the latest pick's answer counts.
  const zipPickRef = useRef(0);
  const [importRunning, setImportRunning] = useState(false);
  const [importReport, setImportReport] = useState<ImportReport | null>(null);
  const importAbortRef = useRef<AbortController | null>(null);

  const [pending, setPending] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [createError, setCreateError] = useState<string | null>(null);
  const [failures, setFailures] = useState<Array<{ docPath: string; message: string }>>([]);
  const [createdWs, setCreatedWs] = useState<string | null>(null);
  // At most one hand-off of the new workspace to the shell.
  const handedOffRef = useRef(false);
  // "Stop uploading": the running loop sends no further file.
  const stoppedRef = useRef(false);
  // Documents that failed so far, readable by Stop while the loop still runs.
  const collectedRef = useRef<Array<{ docPath: string; message: string }>>([]);

  useEffect(() => {
    if (listDatastores === undefined) return;
    let live = true;
    void listDatastores()
      .catch(() => null)
      .then((list) => {
        // A failed re-read keeps the list and the pick already shown: dropping
        // them would send a retried create to the default store unannounced.
        if (!live || list === null) return;
        setDatastores(list);
        // A pick the fresh list no longer holds falls back to the built-in.
        setDatastore((current) =>
          list.some((d) => d.id === current) ? current : defaultDatastoreOf(list)
        );
      });
    return () => {
      live = false;
    };
  }, [datastoreReads, listDatastores]);

  const showStorage = datastores !== null && datastores.length > 1;
  const steps: StepId[] = [
    importing ? "zip" : "name",
    "type",
    ...(showStorage ? (["storage"] as const) : []),
    "documents",
  ];
  const step = steps.includes(chosenStep) ? chosenStep : "documents";
  const stepIndex = steps.indexOf(step);
  const isLast = step === "documents";
  const trimmedName = name.trim();
  const incomplete = trimmedName === "" || (importing && zip === null);
  const storageName = datastores?.find((d) => d.id === datastore)?.name ?? null;

  // The opener gets its focus back. Declared before the step's own focus
  // effect, which would otherwise make the dialog's first field "the opener".
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    return () => opener?.focus();
  }, []);

  // Each step opens on its answer; the last one on its heading, so an Enter
  // still travelling from the step before cannot press Create. Re-runs when a
  // create settles: disabling the pressed button dropped focus to <body>.
  useEffect(() => {
    const answer =
      step === "documents"
        ? null
        : dialogRef.current?.querySelector<HTMLInputElement>('input[type="text"], input:checked');
    (answer ?? headingRef.current)?.focus();
  }, [step, pending]);

  // A picked zip brings its name with it: that is the next thing to check.
  useEffect(() => {
    if (zip !== null) dialogRef.current?.querySelector<HTMLInputElement>('input[type="text"]')?.focus();
  }, [zip]);

  function handOff(ws: string): void {
    if (handedOffRef.current) return;
    handedOffRef.current = true;
    // Nothing can be pressed in the moment before the shell closes the dialog.
    setPending(true);
    onCreated(ws);
  }

  // Escape works even with focus parked on <body> (issue #684). While a create
  // is running there is nothing to cancel, so the dialog stays; once the
  // workspace exists, leaving means going to it.
  useEffect(() => {
    function handleDocumentKeyDown(e: globalThis.KeyboardEvent): void {
      if (e.key !== "Escape") return;
      e.preventDefault();
      if (pending) return;
      if (createdWs !== null) handOff(createdWs);
      else onClose();
    }
    document.addEventListener("keydown", handleDocumentKeyDown);
    return () => document.removeEventListener("keydown", handleDocumentKeyDown);
  }, [pending, createdWs, onClose, onCreated]);

  // The Tab trap listens on the document too: a press on static copy or on a
  // disabled button parks focus on <body>, where the dialog sees no keydown.
  useEffect(() => {
    function handleDocumentTab(e: globalThis.KeyboardEvent): void {
      if (e.key !== "Tab" || dialogRef.current === null) return;
      const focusable = getFocusable(dialogRef.current);
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (first === undefined || last === undefined) {
        e.preventDefault();
        return;
      }
      const active = document.activeElement;
      const outside = !dialogRef.current.contains(active);
      if (e.shiftKey ? active === first || active === headingRef.current || outside : active === last || outside) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      }
    }
    document.addEventListener("keydown", handleDocumentTab);
    return () => document.removeEventListener("keydown", handleDocumentTab);
  }, []);

  // A held Enter answers one step, not all of them.
  function handleKeyDown(e: ReactKeyboardEvent<HTMLDivElement>): void {
    if (e.key === "Enter" && e.repeat) e.preventDefault();
  }

  function goTo(next: StepId | undefined): void {
    if (next === undefined) return;
    setCreateError(null);
    setChosenStep(next);
  }

  function handleSubmit(e: FormEvent<HTMLFormElement>): void {
    e.preventDefault();
    if (pending || createdWs !== null || incomplete) return;
    if (isLast) void handleCreate();
    else goTo(steps[stepIndex + 1]);
  }

  function handleFilesPicked(fileList: FileList | null): void {
    const files = fileList === null ? [] : Array.from(fileList);
    if (files.length > 0) setPicked(planSeedUploads(files));
  }

  async function handleZipPicked(file: File | undefined): Promise<void> {
    if (file === undefined) return;
    const pick = ++zipPickRef.current;
    const result = await inspectWorkspaceZip(file);
    if (pick !== zipPickRef.current) return;
    setZip(result.ok ? result.zip : null);
    setZipError(result.ok ? null : result.message);
    // Each zip suggests its own name, so a second pick never keeps the first's.
    if (result.ok) setName(result.zip.suggestedName);
  }

  async function runImport(ws: string): Promise<void> {
    if (importZip === undefined || zip === null) return;
    const abort = new AbortController();
    importAbortRef.current = abort;
    setPending(true);
    setImportReport(null);
    setImportRunning(true);
    const outcome = await importZip(ws, zip.file, abort.signal);
    setImportRunning(false);
    if (outcome.ok && outcome.skipped.length === 0) {
      handOff(ws);
      return;
    }
    setPending(false);
    setImportReport(outcome);
  }

  async function handleCreate(): Promise<void> {
    setPending(true);
    setCreateError(null);

    // Issue #257: the create body carries the kind directly — no follow-up
    // PATCH to fail halfway.
    const options: { kind: WorkspaceKind; datastore?: string } = { kind };
    const chosenDatastore =
      showStorage && datastore !== defaultDatastoreOf(datastores) ? datastore : null;
    if (chosenDatastore !== null) options.datastore = chosenDatastore;
    // A browser cannot name a folder on the user's machine, so `originPath` is
    // never sent (#596).
    const created = await props.creator.create(trimmedName, undefined, options);
    if (!created.ok) {
      setPending(false);
      setCreateError(createFailureMessage(created.failure));
      // The chosen datastore may have been removed meanwhile: re-read the list.
      if (chosenDatastore !== null) setDatastoreReads((n) => n + 1);
      return;
    }

    const ws = created.workspace.ws;
    setCreatedWs(ws);
    // No scaffold: the zip brings the workspace's documents.
    if (importing) {
      await runImport(ws);
      return;
    }
    const collected = collectedRef.current;

    // The kind's scaffold, written as ORDINARY document creates (D3) — first,
    // so a dashboard's data.json exists before anything can open the page, and
    // before the picked folder's documents land on top.
    if (props.docCreator !== undefined) {
      for (const doc of scaffoldDocsFor(kind, trimmedName)) {
        const outcome = await props.docCreator.createDoc(ws, doc.path, doc.content);
        if (outcome.kind === "failed") {
          collected.push({ docPath: doc.path, message: failureMessage(outcome.failure) });
        }
      }
    }

    const uploads = picked?.uploads ?? [];
    for (const [i, upload] of uploads.entries()) {
      if (stoppedRef.current) return;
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
    if (!stoppedRef.current) finishUploads(ws);
  }

  /** Go to the workspace, unless there are failures to read first. */
  function finishUploads(ws: string): void {
    setProgress(null);
    if (collectedRef.current.length === 0) {
      handOff(ws);
      return;
    }
    setPending(false);
    setFailures([...collectedRef.current]);
  }

  function handleStop(ws: string): void {
    stoppedRef.current = true;
    finishUploads(ws);
  }

  const partial = failures.length > 0 || importReport !== null;
  const dialogTitle = importing ? "Import workspace" : "New workspace";
  const importFailed = importReport !== null && !importReport.ok;
  const stepTitle = importFailed
    ? "The workspace was created, but the import didn’t finish"
    : importReport !== null
      ? "Workspace imported"
      : partial
        ? "Workspace created"
        : importing && isLast
          ? "Ready to import"
          : STEP_TITLES[step];

  return (
    // No backdrop dismissal: a stray click must not discard several answers.
    <div
      role="presentation"
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/30 p-4 pt-20"
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={dialogTitle}
        className="relative flex max-h-[calc(100vh-6rem)] w-full max-w-md flex-col rounded-xl border border-zinc-200 bg-white shadow-xl"
        onKeyDown={handleKeyDown}
      >
        <div className="flex shrink-0 items-center justify-between border-b border-zinc-200 px-5 py-3">
          <p className="text-base font-semibold text-zinc-900">{dialogTitle}</p>
          {partial ? null : (
            <p className="text-[12px] text-zinc-500">{`Step ${stepIndex + 1} of ${steps.length}`}</p>
          )}
        </div>

        <form className="flex min-h-0 flex-1 flex-col" onSubmit={handleSubmit}>
          <div className="dm-scroll min-h-0 flex-1 overflow-y-auto px-5 py-4">
            <h2
              ref={headingRef}
              id="new-workspace-step"
              tabIndex={-1}
              // Focused by script, never a Tab stop. Inline, because the global
              // `:focus-visible` outline beats the utility class.
              style={{ outline: "none" }}
              className="text-[15px] font-semibold text-zinc-900"
            >
              {stepTitle}
            </h2>

            {step === "zip" ? (
              <>
                <p className="mt-1 text-[13px] text-zinc-500">
                  Use a zip made with Export workspace, from this server or another one. It becomes a
                  new workspace, with its comments, suggestions and sign-offs.
                </p>
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <input
                    ref={zipInputRef}
                    type="file"
                    hidden
                    accept=".zip,application/zip"
                    aria-hidden="true"
                    tabIndex={-1}
                    data-testid="workspace-zip-input"
                    onChange={(e) => {
                      void handleZipPicked(e.target.files?.[0]);
                      // Lets the same file be picked again after an error.
                      e.target.value = "";
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => zipInputRef.current?.click()}
                    className="shrink-0 rounded-md border border-zinc-300 bg-white px-3 py-1.5 text-[12px] font-medium text-zinc-700 hover:bg-zinc-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 focus-visible:ring-offset-2"
                  >
                    {zip === null ? "Choose zip…" : "Choose another zip…"}
                  </button>
                  {zip !== null ? (
                    <p className="min-w-0 break-words text-[12px] text-zinc-600">
                      {`${countOf(zip.fileCount, "file")} in ${zip.file.name}`}
                    </p>
                  ) : null}
                </div>
                {zipError !== null ? (
                  <p role="alert" className="mt-3 text-[12px] text-red-600">
                    {zipError}
                  </p>
                ) : null}
              </>
            ) : null}

            {step === "name" ? (
              <p className="mt-1 text-[13px] text-zinc-500">
                A workspace holds a set of documents. Use a project, team or topic name.
              </p>
            ) : null}

            {step === "name" || (step === "zip" && zip !== null) ? (
              <>
                {step === "zip" ? (
                  <p className="mt-4 text-[13px] font-medium text-zinc-800">Name</p>
                ) : null}
                <input
                  type="text"
                  value={name}
                  aria-label="Workspace name"
                  placeholder="Product plans"
                  autoComplete="off"
                  onChange={(e) => setName(e.target.value)}
                  className={`${step === "zip" ? "mt-1" : "mt-3"} w-full min-w-0 rounded-md border border-zinc-300 bg-white px-3 py-2 text-[13px] text-zinc-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400`}
                />
              </>
            ) : null}

            {step === "type" ? (
              <>
                <p className="mt-1 text-[13px] text-zinc-500">
                  Project suits most work. You can change this later.
                </p>
                <div
                  role="radiogroup"
                  aria-label="Workspace type"
                  className="mt-3 flex flex-col gap-2"
                >
                  {KIND_CARDS.map((card) => (
                    <ChoiceCard
                      key={card.kind}
                      group="new-workspace-type"
                      value={card.kind}
                      checked={kind === card.kind}
                      onChoose={() => setKind(card.kind)}
                      title={card.label}
                      description={card.description}
                      glyph={kindGlyph(card.kind)}
                    />
                  ))}
                </div>
              </>
            ) : null}

            {step === "storage" && datastores !== null ? (
              <>
                <p className="mt-1 text-[13px] text-zinc-500">
                  A workspace keeps the storage it was created in.
                </p>
                <div role="radiogroup" aria-label="Storage" className="mt-3 flex flex-col gap-2">
                  {datastores.map((d) => (
                    <ChoiceCard
                      key={d.id}
                      group="new-workspace-storage"
                      value={d.id}
                      checked={datastore === d.id}
                      onChoose={() => setDatastore(d.id)}
                      title={d.name}
                      description={
                        d.durable ? d.label : `${d.label} (not kept when the server restarts)`
                      }
                    />
                  ))}
                </div>
              </>
            ) : null}

            {isLast && !partial && !importing ? (
              <>
                <p className="mt-1 text-[13px] text-zinc-500">
                  Optional. Upload the Markdown, HTML, JSON and code files in a folder on this
                  computer, or add documents later. Other files are skipped.
                </p>
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  {/* Hidden real input — the styled button is the affordance. */}
                  <input
                    ref={fileInputRef}
                    type="file"
                    hidden
                    multiple
                    aria-hidden="true"
                    tabIndex={-1}
                    data-testid="cloud-workspace-folder-input"
                    // `webkitdirectory`/`directory` are not in React's typed
                    // HTML attributes; spread them so folder picking survives
                    // without an `any` on the element.
                    {...({ webkitdirectory: "", directory: "" } as Record<string, string>)}
                    onChange={(e) => {
                      handleFilesPicked(e.target.files);
                      // Lets the same folder be picked again after Remove.
                      e.target.value = "";
                    }}
                  />
                  <button
                    type="button"
                    disabled={pending}
                    onClick={() => fileInputRef.current?.click()}
                    className="shrink-0 rounded-md border border-zinc-300 bg-white px-3 py-1.5 text-[12px] font-medium text-zinc-700 hover:bg-zinc-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 focus-visible:ring-offset-2 disabled:opacity-60"
                  >
                    Choose folder…
                  </button>
                  {picked !== null ? (
                    <>
                      <p className="min-w-0 break-words text-[12px] text-zinc-600">
                        {pickedSummaryOf(picked)}
                      </p>
                      <button
                        type="button"
                        disabled={pending}
                        aria-label="Remove folder"
                        onClick={() => {
                          setPicked(null);
                          headingRef.current?.focus();
                        }}
                        className="rounded text-[12px] font-medium text-zinc-500 underline hover:text-zinc-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:opacity-60"
                      >
                        Remove
                      </button>
                    </>
                  ) : null}
                </div>
              </>
            ) : null}

            {isLast && !partial ? (
              <dl
                aria-label="Summary"
                className="mt-4 flex flex-col gap-1 rounded-lg bg-zinc-50 px-3 py-2.5 text-[12px]"
              >
                <SummaryRow term="Name" value={trimmedName} />
                <SummaryRow term="Type" value={kindWord(kind)} />
                {zip !== null ? (
                  <SummaryRow term="Zip" value={`${zip.file.name}, ${countOf(zip.fileCount, "file")}`} />
                ) : null}
                {storageName !== null ? <SummaryRow term="Storage" value={storageName} /> : null}
              </dl>
            ) : null}

            {progress !== null ? (
              <p role="status" aria-live="polite" className="mt-3 text-[12px] text-zinc-500">
                {`Uploading ${progress.done + 1} of ${progress.total}…`}
              </p>
            ) : null}

            {importRunning ? (
              <p role="status" aria-live="polite" className="mt-3 text-[12px] text-zinc-500">
                Importing… A large zip can take a few minutes. Keep this page open.
              </p>
            ) : null}

            {importReport !== null && !importReport.ok ? (
              <p role="alert" className="mt-2 text-[12px] text-red-600">
                {importReport.message}
              </p>
            ) : null}

            {importReport !== null && importReport.ok ? (
              <div role="alert" className="mt-2 text-[12px] text-zinc-700">
                <p>
                  {`${countOf(importReport.imported, "file")} imported. ${countOf(importReport.skipped.length, "file")} left out:`}
                </p>
                <ul aria-label="Files left out" className="mt-1 space-y-0.5">
                  {importReport.skipped.map((file) => (
                    <li key={file.path} className="break-words">
                      {`${file.path}: ${file.message}`}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            {createError !== null ? (
              <p role="alert" className="mt-3 text-[12px] text-red-600">
                {createError}
              </p>
            ) : null}

            {failures.length > 0 ? (
              <div role="alert" className="mt-2 text-[12px] text-red-600">
                <p>
                  {`${failures.length} file${failures.length === 1 ? "" : "s"} could not be uploaded.`}
                </p>
                <ul aria-label="Files that could not be uploaded" className="mt-1 space-y-0.5">
                  {failures.map((failure) => (
                    <li key={failure.docPath} className="break-words">
                      {`${failure.docPath}: ${failure.message}`}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-zinc-200 px-5 py-3">
            {importFailed && createdWs !== null ? (
              <button
                type="button"
                disabled={pending}
                onClick={(e) => {
                  if (e.detail <= 1) void runImport(createdWs);
                }}
                className={`${CANCEL_BUTTON_CLASSES} disabled:opacity-60`}
              >
                Try again
              </button>
            ) : null}
            {partial ? (
              <button
                type="button"
                disabled={pending}
                onClick={(e) => {
                  // It can take Stop's place: a double-click there must not
                  // dismiss the failures unread.
                  if (createdWs !== null && e.detail <= 1) handOff(createdWs);
                }}
                className={`${CONFIRM_BUTTON_CLASSES} disabled:opacity-60`}
              >
                {importFailed ? "Open workspace" : "Done"}
              </button>
            ) : importRunning ? (
              <button
                type="button"
                onClick={(e) => {
                  // It takes Import's place: not the second half of a double-click.
                  if (e.detail <= 1) importAbortRef.current?.abort();
                }}
                className={CANCEL_BUTTON_CLASSES}
              >
                Stop importing
              </button>
            ) : progress !== null && createdWs !== null ? (
              // The workspace exists, so a slow upload need not hold anyone here.
              <button
                type="button"
                onClick={(e) => {
                  // It takes Create's place: not the second half of a
                  // double-click there.
                  if (e.detail <= 1) handleStop(createdWs);
                }}
                className={CANCEL_BUTTON_CLASSES}
              >
                Stop uploading
              </button>
            ) : (
              <>
                {stepIndex > 0 ? (
                  <button
                    type="button"
                    disabled={pending}
                    onClick={() => goTo(steps[stepIndex - 1])}
                    className={`${CANCEL_BUTTON_CLASSES} mr-auto disabled:opacity-60`}
                  >
                    Back
                  </button>
                ) : null}
                <button
                  type="button"
                  disabled={pending}
                  onClick={onClose}
                  className={`${CANCEL_BUTTON_CLASSES} disabled:opacity-60`}
                >
                  Cancel
                </button>
                {/* ONE element for Next and Create, so the second half of a
                    double-click arrives here with `detail` 2: it must neither
                    skip a question nor create. */}
                <button
                  type="submit"
                  disabled={pending || incomplete}
                  aria-busy={pending ? "true" : undefined}
                  onClick={(e) => {
                    if (e.detail > 1) e.preventDefault();
                  }}
                  className={`${CONFIRM_BUTTON_CLASSES} disabled:opacity-60`}
                >
                  {!isLast ? "Next" : pending ? "Creating…" : importing ? "Import" : "Create"}
                </button>
              </>
            )}
          </div>
        </form>
      </div>
    </div>
  );
}
