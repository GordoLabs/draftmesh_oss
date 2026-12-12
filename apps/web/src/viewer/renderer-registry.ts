// Per-format renderer registry for the opaque-document viewer shell (#141).
//
// A binary format's preview renderer registers here BY FORMAT — matching the
// FormatDescriptor doc-comment's prescription that renderers live "per-format
// in their own layers (web, engine)" (contracts paths.ts). The shell is the
// only consumer: it looks the loader up when a binary doc opens and mounts the
// component over the fetched bytes.
//
// Loaders are dynamic imports by construction (`() => import("./…")`), the
// app's only code-splitting mechanism (root.tsx precedent) — a multi-hundred-KB
// parser chunk is fetched only when a doc of that format opens. CSP is
// self-only (`script-src 'self'`, host/static.ts), so parser libraries must be
// bundled, never CDN-loaded; the dynamic-import shape enforces bundling.
//
// No renderer ships built-in: docx/xlsx/pptx renderers are their own issues.
// An absent entry is a first-class state — the shell renders the "No preview
// for this file type" fallback and never fetches bytes for it.

import type { JSX } from "react";
import type { DocFormat } from "@draftmesh/contracts";

export interface OpaqueRendererProps {
  bytes: Uint8Array;
  path: string;
  format: DocFormat;
}

export type OpaqueRendererComponent = (props: OpaqueRendererProps) => JSX.Element;

export type OpaqueRendererLoader = () => Promise<{ default: OpaqueRendererComponent }>;

const registry = new Map<DocFormat, OpaqueRendererLoader>();

/** Register (or replace) the preview renderer for a binary format. */
export function registerOpaqueRenderer(format: DocFormat, load: OpaqueRendererLoader): void {
  registry.set(format, load);
}

/** The registered loader for a format, or undefined (→ shell fallback). */
export function opaqueRendererFor(format: DocFormat): OpaqueRendererLoader | undefined {
  return registry.get(format);
}
