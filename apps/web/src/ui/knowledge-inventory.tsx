import { useEffect, useMemo, useState, type JSX } from "react";
import type { DocListItem, WorkspaceKnowledgeHint } from "@draftmesh/contracts";
import {
  groupKnowledgeDocs,
  hasKnowledgeStatusControls,
  knowledgeHintLabel,
  knowledgeMetadataLines,
  type KnowledgeStatusFilter,
} from "../workspaces/knowledge-view";

const FILTERS: readonly { value: KnowledgeStatusFilter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "stable", label: "Stable" },
  { value: "draft", label: "Draft" },
  { value: "deprecated", label: "Deprecated" },
];

export function KnowledgeMetadata(props: { doc: DocListItem; now: number }): JSX.Element | null {
  const facts = props.doc.knowledge;
  if (facts === undefined) return null;
  const lines = knowledgeMetadataLines(facts, props.now);
  return (
    <span data-dm-knowledge-metadata className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-zinc-500">
      {lines.map((line) => <span key={line}>{line}</span>)}
    </span>
  );
}

export function KnowledgeInventory(props: {
  workspaceKey: string;
  hint: WorkspaceKnowledgeHint;
  docs: readonly DocListItem[];
  /** Fixed clock for deterministic callers/tests. Omit to advance at expiry boundaries. */
  now?: number;
  excludePaths?: ReadonlySet<string>;
  titleFor: (path: string) => string;
  detailFor?: (doc: DocListItem) => string;
  onOpen: (path: string) => void;
}): JSX.Element {
  const [filter, setFilter] = useState<KnowledgeStatusFilter>("all");
  const [hideExpired, setHideExpired] = useState(false);
  const [liveNow, setLiveNow] = useState(() => Date.now());
  useEffect(() => {
    setFilter("all");
    setHideExpired(false);
  }, [props.workspaceKey]);
  useEffect(() => {
    if (props.now !== undefined) return;
    const clock = Date.now();
    const futureDeadlines = props.docs.flatMap((doc) => {
      const raw = doc.knowledge?.staleAfter;
      if (raw === undefined) return [];
      const deadline = Date.parse(raw);
      return Number.isFinite(deadline) && deadline > clock ? [deadline] : [];
    });
    if (futureDeadlines.length === 0) return;
    const nearest = Math.min(...futureDeadlines);
    const delay = Math.min(nearest - clock, 2_147_483_647);
    const timer = window.setTimeout(() => setLiveNow(Date.now()), delay);
    return () => window.clearTimeout(timer);
  }, [props.docs, props.now, liveNow]);
  const now = props.now ?? Date.now();
  const groups = useMemo(
    () => groupKnowledgeDocs(props.docs, {
      filter,
      hideExpired,
      now,
      ...(props.excludePaths === undefined ? {} : { excludePaths: props.excludePaths }),
    }),
    [props.docs, props.excludePaths, filter, hideExpired, now]
  );
  const hasControls = hasKnowledgeStatusControls(props.docs);
  const hasExpiryControl = props.docs.some((doc) => doc.knowledge?.staleAfter !== undefined);
  const clear = (): void => {
    setFilter("all");
    setHideExpired(false);
  };

  return (
    <section aria-label="Knowledge" data-dm-knowledge-inventory className="mt-6">
      <div>
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-lg font-semibold text-zinc-900">
            Knowledge
          </h2>
          <span className="text-[11px] text-zinc-500">{knowledgeHintLabel(props.hint)}</span>
        </div>
        <p className="mt-1 text-[12px] leading-5 text-zinc-500">
          File metadata can be written by anyone who can edit the document. DraftMesh sign-offs are shown separately.
        </p>
        <p className="text-[11px] text-zinc-400">Missing status is not recorded as stable.</p>
        {hasControls || hasExpiryControl ? (
          <div className="mt-3 flex flex-wrap items-center gap-2" aria-label="Knowledge filters">
            {hasControls ? FILTERS.map((item) => (
              <button
                key={item.value}
                type="button"
                aria-pressed={filter === item.value}
                onClick={() => setFilter(item.value)}
                className={`h-8 rounded-md border px-3 text-[12px] font-medium ${filter === item.value ? "border-zinc-700 bg-zinc-800 text-white" : "border-zinc-300 bg-white text-zinc-700"}`}
              >
                {item.label}
              </button>
            )) : null}
            {hasExpiryControl ? (
              <label className={`h-8 inline-flex items-center gap-2 rounded-md border border-zinc-300 bg-white px-3 text-[12px] text-zinc-700`}>
                <input type="checkbox" checked={hideExpired} onChange={(event) => setHideExpired(event.target.checked)} />
                Hide expired
              </label>
            ) : null}
          </div>
        ) : null}
      </div>

      {groups.length === 0 ? (
        <div className="py-8" role="status">
          <p className="text-[13px] text-zinc-500">No matching loaded documents.</p>
          <button type="button" onClick={clear} className="mt-2 text-[13px] font-medium text-blue-700 hover:underline">
            Clear filters
          </button>
        </div>
      ) : (
        groups.map((group) => (
          <section key={group.type ?? "other"} aria-label={group.type ?? "Other documents"} className="mt-5">
            <h3 className="dm-section-label mb-1">
              {group.type ?? "Other documents"}
            </h3>
            <ul className="m-0 list-none p-0">
              {group.docs.map((doc) => {
                const detail = props.detailFor?.(doc) ?? "";
                return (
                  <li key={doc.path} className="border-b border-zinc-200 py-3 last:border-b-0">
                    <button
                      type="button"
                      onClick={() => props.onOpen(doc.path)}
                      className="w-full rounded text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
                    >
                      <span className="block text-[14px] font-medium text-zinc-900">{props.titleFor(doc.path)}</span>
                      <span className="block text-[12px] text-zinc-500">{doc.path}</span>
                      {detail === "" ? null : <span className="mt-0.5 block text-[12px] text-zinc-500">{detail}</span>}
                      <KnowledgeMetadata doc={doc} now={now} />
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        ))
      )}
    </section>
  );
}
