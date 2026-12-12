// The page-kind landing body — dashboard and prototype (issue #257, D3;
// prototype screen 5).
//
// The two kinds share one shape and differ only in what surrounds the page:
// a dashboard is a VIEW OVER DATA, so its data documents sit beside it; a
// prototype is the SUBJECT OF A REVIEW, so its sign-off state leads.
//
// FULL-BLEED is the change D3 names. The ordinary document view draws an
// `.html` document in a fixed box inside the document card; here the entry
// page takes the whole document region — the card's width and the viewport's
// height — with the data strip beside it. The ordinary view is untouched and
// one click away ("Open <path>"), which is where comments, history and the
// sign-off DECISION live.
//
// The frame is read-only in practice: `window.draftmesh.writeJson` needs the
// host-side confirm dialog that the document view wires, and this landing does
// not carry it. Reading (`readJson` / `onDataChange`) works, which is what a
// dashboard needs.
//
// SIGN-OFF IS A RECORD HERE, NEVER A CONTROL. The decision buttons are an
// edit-rated write with their own capability rules and staleness handling
// (`ApprovalControls`); duplicating them on a landing page would be a second
// implementation of the rule that decides which requests a decision closes.
// This card reads the entry document once and reports what it found. If that
// read fails it says the state is unknown — never "no sign-off requested",
// which is the reassuring-direction lie (#211).

import { useEffect, useMemo, useRef, useState, type JSX } from "react";
import {
  isGuestPrincipalId,
  signoffStanding,
  standingApprovals,
  type Annotation,
  type ApprovalPayload,
} from "@draftmesh/contracts";
import type { DaemonRequest } from "../connection/connection-store";
import { docReadPath, parseDocReadBody } from "../workspaces/doc-read-store";
import type { MapDoc } from "../workspaces/workspace-map-store";
import { HtmlDocFrame, parseDocFrameEvent } from "./html-doc-frame";

const CARD = "rounded-lg border border-zinc-200 bg-white px-3 py-2.5";

export const PAGES_ARE_SINGLE_FILE_COPY = "Pages are single-file HTML plus JSON data in v1.";

/**
 * The entry page of a page-kind workspace: `index.html` at the root, else the
 * single root-level `.html`. Ambiguity (two or more, no index) yields null —
 * the landing then falls back to the map rather than picking one.
 */
export function entryPageOf(docs: readonly MapDoc[]): string | null {
  const rootHtml = docs.filter((doc) => !doc.path.includes("/") && /\.html?$/i.test(doc.path));
  const index = rootHtml.find((doc) => /^index\.html?$/i.test(doc.path));
  if (index !== undefined) return index.path;
  return rootHtml.length === 1 ? (rootHtml[0]?.path ?? null) : null;
}

/** Root-level `.json` documents — a dashboard's data (D3). */
export function dataDocsOf(docs: readonly MapDoc[]): MapDoc[] {
  return docs.filter((doc) => !doc.path.includes("/") && /\.json$/i.test(doc.path));
}

type SignoffState =
  | { status: "loading" }
  /** The read failed — the state is UNKNOWN, which is not the same as "none". */
  | { status: "unknown" }
  | { status: "read"; approvals: Annotation[]; requests: Annotation[]; contentHash: string };

function SignoffCard(props: {
  ws: string;
  path: string;
  request: DaemonRequest;
  onOpen: () => void;
}): JSX.Element {
  const [state, setState] = useState<SignoffState>({ status: "loading" });

  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading" });
    void (async () => {
      let res: Response;
      try {
        res = await props.request(docReadPath(props.ws, props.path));
      } catch {
        if (!cancelled) setState({ status: "unknown" });
        return;
      }
      if (cancelled) return;
      if (!res.ok) {
        setState({ status: "unknown" });
        return;
      }
      let parsed: ReturnType<typeof parseDocReadBody> = null;
      try {
        parsed = parseDocReadBody(await res.json());
      } catch {
        parsed = null;
      }
      if (cancelled) return;
      if (parsed === null) {
        setState({ status: "unknown" });
        return;
      }
      setState({
        status: "read",
        // Issue #276 D3: one standing decision per reviewer, collapsed on READ
        // because files in the wild already carry a reviewer's superseded
        // decision. `standingApprovals` filters to approvals itself, so the
        // memo below (and `signoffStanding` through it, I6) never sees one.
        approvals: standingApprovals(parsed.markers),
        requests: parsed.markers.filter((m) => m.type === "approval_request" && m.status !== "resolved"),
        contentHash: parsed.contentHash,
      });
    })();
    return () => {
      cancelled = true;
    };
  }, [props.request, props.ws, props.path]);

  const standing = useMemo(() => {
    if (state.status !== "read") return null;
    return signoffStanding(
      state.approvals.map((a) => {
        const payload = a.payload as ApprovalPayload;
        return {
          decision: payload.decision,
          external: isGuestPrincipalId(a.principalId),
          stale: state.contentHash !== "" && payload.contentHash !== state.contentHash,
          // #887 D10.2: a Reviewer-seat approval never approves on its own.
          reviewer: payload.seat === "reviewer",
        };
      })
    );
  }, [state]);

  let badge: JSX.Element;
  let line: string;
  if (state.status === "loading") {
    badge = <span className="rounded-full border border-zinc-300 px-2 py-0.5 text-[12px] text-zinc-500">Reading…</span>;
    line = "Reading the page's sign-off state.";
  } else if (state.status === "unknown") {
    badge = <span className="rounded-full border border-zinc-300 px-2 py-0.5 text-[12px] text-zinc-500">Unknown</span>;
    line = "The page couldn't be read, so its sign-off state isn't known here.";
  } else if (standing === "approved") {
    badge = (
      <span className="rounded-full border border-emerald-300 bg-emerald-50 px-2 py-0.5 text-[12px] font-medium text-emerald-800">
        ✓ Approved
      </span>
    );
    line = "This prototype has a standing approval on its current text.";
  } else if (standing === "awaiting_author") {
    badge = (
      <span className="rounded-full border border-sky-300 bg-sky-50 px-2 py-0.5 text-[12px] font-medium text-sky-800">
        Awaiting author
      </span>
    );
    line = "Reviewed, not yet approved — an author's approval is still needed.";
  } else if (standing === "awaiting_internal") {
    badge = (
      <span className="rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-[12px] font-medium text-amber-900">
        Awaiting internal
      </span>
    );
    line = "Approved by a guest only — an internal sign-off is still needed.";
  } else if (state.requests.length > 0) {
    badge = (
      <span className="rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-[12px] font-medium text-amber-900">
        ○ Pending
      </span>
    );
    line = `${state.requests.length} open sign-off ${state.requests.length === 1 ? "request" : "requests"} on this page.`;
  } else {
    badge = <span className="rounded-full border border-zinc-300 px-2 py-0.5 text-[12px] text-zinc-600">Not signed off</span>;
    line = "No standing approval and no open request.";
  }

  return (
    <div data-dm-prototype-signoff={state.status === "read" ? (standing ?? "none") : state.status} className={`${CARD} mb-3`}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="dm-section-label">Sign-off</span>
        {badge}
        <span className="text-[12px] text-zinc-600">{line}</span>
        <button
          type="button"
          onClick={props.onOpen}
          className="ml-auto rounded border border-zinc-300 bg-white px-2 py-1 text-[12px] font-medium text-zinc-700 hover:bg-zinc-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
        >
          Open {props.path}
        </button>
      </div>
    </div>
  );
}

export function PageLanding(props: {
  ws: string;
  kind: "dashboard" | "prototype";
  entryPath: string;
  docs: readonly MapDoc[];
  request: DaemonRequest;
  onOpenDoc: (path: string) => void;
}): JSX.Element {
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const dataDocs = dataDocsOf(props.docs);

  // Issue #408: a relative link inside the entry page (a prototype index
  // pointing at a sibling board) arrives as a validated `navigate` bridge
  // message; open it the way the aside's own buttons do. `event.source`
  // against the frame's own contentWindow is the discriminator — the sandboxed
  // frame's `event.origin` is always "null" (contracts/doc-frame.ts). The
  // callback lives in a ref because the parent rebuilds it every render.
  const onOpenDocRef = useRef(props.onOpenDoc);
  onOpenDocRef.current = props.onOpenDoc;
  useEffect(() => {
    function onMessage(event: MessageEvent): void {
      const msg = parseDocFrameEvent(event, frameRef.current?.contentWindow ?? null);
      if (msg !== null && msg.dm === "navigate") onOpenDocRef.current(msg.doc);
    }
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  return (
    <div data-dm-page-landing={props.kind} className="flex min-h-0 flex-1 flex-col">
      {props.kind === "prototype" ? (
        <SignoffCard
          ws={props.ws}
          path={props.entryPath}
          request={props.request}
          onOpen={() => props.onOpenDoc(props.entryPath)}
        />
      ) : null}
      <div className="flex min-h-0 flex-1 flex-col gap-3 lg:flex-row">
        <div className="flex min-h-[60vh] min-w-0 flex-1 flex-col lg:min-h-0">
          <HtmlDocFrame
            ws={props.ws}
            path={props.entryPath}
            request={props.request}
            frameRef={frameRef}
            stale={false}
            fullBleed
            onRefresh={() => {
              /* The landing holds no per-frame bookkeeping to reset. */
            }}
          />
        </div>
        <aside aria-label="Data documents" className={`${CARD} shrink-0 lg:w-72`}>
          <h3 className="dm-section-label">Data documents</h3>
          {dataDocs.length === 0 ? (
            <p className="mt-2 text-[12px] text-zinc-500">
              {props.kind === "prototype"
                ? "None. A prototype is the subject of a review, not a view over data."
                : "None yet — a dashboard reads sibling .json documents through window.draftmesh."}
            </p>
          ) : (
            <ul className="m-0 mt-2 list-none p-0">
              {dataDocs.map((doc) => (
                <li key={doc.path} className="border-b border-zinc-100 py-1.5 last:border-b-0">
                  <button
                    type="button"
                    onClick={() => props.onOpenDoc(doc.path)}
                    className="rounded text-left font-mono text-[12px] text-zinc-800 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
                  >
                    {doc.path}
                  </button>
                  {doc.summary !== "" ? (
                    <p className="mt-0.5 text-[11px] leading-4 text-zinc-500">{doc.summary}</p>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
          <p className="mt-2 text-[11px] text-zinc-400">{PAGES_ARE_SINGLE_FILE_COPY}</p>
          <button
            type="button"
            onClick={() => props.onOpenDoc(props.entryPath)}
            className="mt-2 rounded border border-zinc-300 bg-white px-2 py-1 text-[12px] font-medium text-zinc-700 hover:bg-zinc-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
          >
            Open {props.entryPath}
          </button>
        </aside>
      </div>
    </div>
  );
}
