// What app://deployer/ serves: files inside the renderer folder, nothing else.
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

/** The file a URL names, relative to the renderer folder; null for anything outside it. */
export function assetPath(url: string): string | null {
  let parsed: URL;
  let path: string;
  try {
    parsed = new URL(url);
    path = decodeURIComponent(parsed.pathname);
  } catch {
    return null;
  }
  if (`${parsed.protocol}//${parsed.host}` !== APP_ORIGIN) return null;
  if (path === "/" || path === "") return "index.html";
  const parts = path.slice(1).split("/");
  if (parts.some((p) => !/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(p))) return null;
  return parts.join("/");
}

export async function serveAsset(root: string, request: { method: string; url: string }): Promise<Response> {
  const path = assetPath(request.url);
  const type = path && TYPES[extname(path)];
  const missing = () => new Response("Not found", { status: 404, headers: HEADERS });
  if (request.method !== "GET" || !path || !type) return missing();
  try {
    const file = await realpath(join(root, path));
    const inside = relative(await realpath(root), file);
    if (inside.startsWith(`..${sep}`) || inside === ".." || isAbsolute(inside)) return missing();
    return new Response(new Uint8Array(await readFile(file)), { headers: { ...HEADERS, "content-type": type } });
  } catch {
    return missing();
  }
}
