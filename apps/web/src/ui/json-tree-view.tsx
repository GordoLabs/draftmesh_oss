// Read-only pretty view for JSON docs (JSON doc support): a collapsible tree
// over the parsed value. Deliberately dependency-free and stateless per node
// beyond open/closed — JSON docs are data stores whose primary consumer is an
// HTML doc's dashboard; this view exists so a human can inspect and spot-check
// the data without reading raw source. Invalid JSON falls back to a notice +
// raw content (document-view also drops such docs into code mode; this
// fallback covers read-only overlay/preview contexts where it can't).
//
// THE DEFAULT RECOVERY HINT MUST BE TRUE ON EVERY SURFACE. This component is
// shared, and the invalid-JSON notice tells the reader how to fix the file —
// so the advice a call site gets *by omission* has to hold wherever the
// component can be mounted. The phone surface has no mode switch at all
// (`DocMode` lives only in ui/document-view.tsx), so "fix it in Code view" is
// false there; the default therefore names only the external editor, and a
// surface that really does have a Code view opts into the more specific line
// via `recoveryHint`. Pointed the other way round, a new call site would
// silently inherit advice about an affordance it does not have.

import { useState, type JSX } from "react";

// Auto-expand three levels. The canonical dashboard-data shape is
// `{"rows": [{…}]}` — root, array, first record — so anything shallower lands
// the reader on a collapsed index node instead of on actual data.
const INITIAL_OPEN_DEPTH = 3;

// True on every surface: an external editor is the one recovery route that
// exists regardless of which modes the host offers. See the header rule.
const DEFAULT_RECOVERY_HINT = "Fix it in an external editor.";

function Primitive({ value }: { value: unknown }): JSX.Element {
  if (typeof value === "string") {
    return <span className="text-emerald-700">{JSON.stringify(value)}</span>;
  }
  if (typeof value === "number") return <span className="text-sky-700">{String(value)}</span>;
  if (typeof value === "boolean") return <span className="text-purple-700">{String(value)}</span>;
  return <span className="text-zinc-400">null</span>;
}

function isContainer(value: unknown): value is Record<string, unknown> | unknown[] {
  return typeof value === "object" && value !== null;
}

function containerSummary(value: Record<string, unknown> | unknown[]): string {
  if (Array.isArray(value)) {
    return value.length === 1 ? "[1 item]" : `[${value.length} items]`;
  }
  const n = Object.keys(value).length;
  return n === 1 ? "{1 key}" : `{${n} keys}`;
}

function Node(props: { name: string | null; value: unknown; depth: number }): JSX.Element {
  const { name, value, depth } = props;
  const [open, setOpen] = useState(depth < INITIAL_OPEN_DEPTH);

  const label = name !== null ? <span className="text-zinc-800">{name}</span> : null;

  if (!isContainer(value)) {
    return (
      <div className="flex gap-2" style={{ paddingLeft: `${depth * 16}px` }}>
        {label}
        {label !== null ? <span className="text-zinc-400">:</span> : null}
        <Primitive value={value} />
      </div>
    );
  }

  const entries: Array<[string, unknown]> = Array.isArray(value)
    ? value.map((v, i) => [String(i), v] as [string, unknown])
    : Object.entries(value);

  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="flex cursor-pointer gap-2 rounded px-1 text-left hover:bg-zinc-100"
        style={{ paddingLeft: `${depth * 16}px` }}
      >
        <span aria-hidden="true" className="w-3 select-none text-zinc-400">
          {open ? "▾" : "▸"}
        </span>
        {label ?? <span className="text-zinc-500">{Array.isArray(value) ? "[]" : "{}"}</span>}
        <span className="text-zinc-400">{containerSummary(value)}</span>
      </button>
      {open
        ? entries.map(([key, child]) => (
            <Node key={key} name={key} value={child} depth={depth + 1} />
          ))
        : null}
    </div>
  );
}

export function JsonTreeView({
  content,
  recoveryHint = DEFAULT_RECOVERY_HINT,
}: {
  content: string;
  // How this surface says the file can be fixed. Only the recovery clause —
  // the "Invalid JSON — showing the raw file." lead stays here so no call site
  // can drop it, and both clauses stay inside the one `role="status"` element
  // so the notice is announced as a single status.
  recoveryHint?: string;
}): JSX.Element {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return (
      <div data-dm-json-tree className="flex flex-col gap-2">
        <p role="status" className="text-sm text-amber-700">
          Invalid JSON — showing the raw file. {recoveryHint}
        </p>
        <pre className="overflow-x-auto rounded-lg border border-zinc-200 bg-zinc-50 p-4 font-mono text-[13px] text-zinc-800">
          {content}
        </pre>
      </div>
    );
  }
  return (
    <div
      data-dm-json-tree
      className="rounded-lg border border-zinc-200 bg-white p-4 font-mono text-[13px] leading-6"
    >
      <Node name={null} value={parsed} depth={0} />
    </div>
  );
}
