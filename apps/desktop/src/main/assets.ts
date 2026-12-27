// The files of the pages: those inside one folder, nothing else. For app://deployer/ and for a Deployer server.
import { readFile, realpath } from "node:fs/promises";
import { extname, isAbsolute, join, relative, sep } from "node:path";
import { APP_ORIGIN } from "./origin";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

const HEADERS = {
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; " +
    "connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

/** The file a URL of the app names, relative to the renderer folder; null for anything outside it. */
export function assetPath(url: string): string | null {
  if (!URL.canParse(url)) return null;
  const { protocol, host, pathname } = new URL(url);
  return `${protocol}//${host}` === APP_ORIGIN ? fileAt(pathname) : null;
}

export function fileAt(pathname: string): string | null {
  let path: string;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (path === "/" || path === "") return "index.html";
  const parts = path.slice(1).split("/");
  if (parts.some((p) => !/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(p))) return null;
  return parts.join("/");
}

/** The file at a path that assetPath() or a caller like it allowed; null when it may not be served. */
export async function readAsset(root: string, path: string): Promise<{ type: string; body: Uint8Array<ArrayBuffer> } | null> {
  const type = TYPES[extname(path)];
  if (!type) return null;
  try {
    const file = await realpath(join(root, path));
    const inside = relative(await realpath(root), file);
    if (inside.startsWith(`..${sep}`) || inside === ".." || isAbsolute(inside)) return null;
    return { type, body: new Uint8Array(await readFile(file)) };
  } catch {
    return null;
  }
}

export async function serveAsset(root: string, request: { method: string; url: string }): Promise<Response> {
  const path = assetPath(request.url);
  const asset = request.method === "GET" && path ? await readAsset(root, path) : null;
  if (!asset) return new Response("Not found", { status: 404, headers: HEADERS });
  return new Response(asset.body, { headers: { ...HEADERS, "content-type": asset.type } });
}
