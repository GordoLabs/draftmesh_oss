import * as http from "node:http";
import * as fs from "node:fs";
import * as path from "node:path";
import { increment } from "@draftmesh/platform/obs/metrics";
import { confineExisting } from "../path-confine.js";

/**
 * `img-src` carries `blob:` for issue #73: an <img> can never send the local
 * host's bearer token, so a workspace image asset is fetched through the authed
 * request closure and displayed as an object URL (`blob:`). `data:` stays for
 * inline raster data URIs in document content.
 */
export const STATIC_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'";

export const CONTENT_TYPES: Record<string, string> = {
  ".html":  "text/html; charset=utf-8",
  ".js":    "application/javascript",
  ".mjs":   "application/javascript",
  ".css":   "text/css",
  ".json":  "application/json",
  ".svg":   "image/svg+xml",
  ".png":   "image/png",
  ".jpg":   "image/jpeg",
  ".jpeg":  "image/jpeg",
  ".ico":   "image/x-icon",
  ".webmanifest": "application/manifest+json",
  ".woff2": "font/woff2",
  ".map":   "application/json",
};

export function contentTypeFor(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return CONTENT_TYPES[ext] ?? "application/octet-stream";
}

function sendPlain(res: http.ServerResponse, status: number, body: string): void {
  res.writeHead(status, { "Content-Type": "text/plain" });
  res.end(body);
}

/**
 * `If-None-Match` against a weak validator uses the weak comparison (RFC 9110
 * §13.1.2): `*` or any listed tag equal to ours once the `W/` prefix is dropped.
 */
function etagMatches(header: string, etag: string): boolean {
  const bare = (tag: string): string => tag.trim().replace(/^W\//, "");
  const ours = bare(etag);
  return header.split(",").some((tag) => tag.trim() === "*" || bare(tag) === ours);
}

export async function serveStatic(
  res: http.ServerResponse,
  bundleDir: string | undefined,
  urlPathname: string,
  ifNoneMatch?: string
): Promise<void> {
  if (bundleDir === undefined) {
    sendPlain(res, 404, "Not found");
    return;
  }

  try {
    await fs.promises.access(bundleDir);
  } catch {
    sendPlain(res, 404, "Not found");
    return;
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPathname);
  } catch {
    sendPlain(res, 400, "Bad request");
    return;
  }

  if (decoded.includes("\0")) {
    sendPlain(res, 400, "Bad request");
    return;
  }

  let relPath = decoded.replace(/^\//, "");
  if (relPath === "") {
    relPath = "index.html";
  }

  const isTraversalAttempt =
    relPath.includes("..") ||
    relPath.startsWith("/") ||
    relPath.includes("\0") ||
    /%(2[fF]|5[cC]|00)/.test(urlPathname);

  const confined = await confineExisting(bundleDir, relPath);

  if (confined === null) {
    if (isTraversalAttempt) {
      increment("daemon.static.traversal_refused");
    }
    sendPlain(res, 404, "Not found");
    return;
  }

  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(confined);
  } catch {
    const ext = path.extname(relPath).toLowerCase();
    if (ext !== "") {
      increment("daemon.static.not_found");
      sendPlain(res, 404, "Not found");
    } else {
      await serveSpaFallback(res, bundleDir);
    }
    return;
  }

  if (!stat.isFile()) {
    const ext = path.extname(relPath).toLowerCase();
    if (ext !== "") {
      increment("daemon.static.not_found");
      sendPlain(res, 404, "Not found");
    } else {
      await serveSpaFallback(res, bundleDir);
    }
    return;
  }

  const ct = contentTypeFor(confined);
  const ext = path.extname(confined).toLowerCase();
  // Only what Vite emits into `assets/` is content-hashed: those names change
  // whenever their bytes do and may be cached forever. Everything else keeps a
  // stable name — index.html, #191's manifest.webmanifest + icons (together the
  // installed PWA's identity), and everything copied from `public/`, like the
  // Help screenshots under `help/` (#520) — so it must revalidate. Freezing one
  // for a year means a corrected manifest, icon or screenshot can never reach a
  // browser that saw an earlier build.
  const hashed = ext !== ".html" && relPath.split("/")[0] === "assets";
  const cacheControl = hashed ? "public, max-age=31536000, immutable" : "no-cache";
  // A revalidating file carries a validator, so `no-cache` costs a 304 rather
  // than the whole body again (the Help screenshots are ~3 MB together).
  const etag = hashed ? undefined : `W/"${stat.size.toString(16)}-${Math.trunc(stat.mtimeMs).toString(16)}"`;
  const validators: Record<string, string> =
    etag === undefined ? {} : { ETag: etag, "Last-Modified": stat.mtime.toUTCString() };
  const htmlHeaders: Record<string, string> =
    ext === ".html"
      ? { "Content-Security-Policy": STATIC_CSP, "X-Frame-Options": "DENY" }
      : {};

  if (etag !== undefined && ifNoneMatch !== undefined && etagMatches(ifNoneMatch, etag)) {
    res.writeHead(304, { "Cache-Control": cacheControl, ...validators });
    res.end();
    increment("daemon.static.not_modified");
    return;
  }

  res.writeHead(200, {
    "Content-Type": ct,
    "Cache-Control": cacheControl,
    ...validators,
    ...htmlHeaders,
    "X-Content-Type-Options": "nosniff",
  });

  const stream = fs.createReadStream(confined);
  stream.on("error", (err: NodeJS.ErrnoException) => {
    increment("daemon.static.read_error", { code: err.code ?? "unknown" });
    if (!res.headersSent) {
      sendPlain(res, 500, "Internal server error");
    } else {
      res.destroy();
    }
  });
  stream.pipe(res);
  increment("daemon.static.served");
}

async function serveSpaFallback(
  res: http.ServerResponse,
  bundleDir: string
): Promise<void> {
  const indexPath = path.join(bundleDir, "index.html");
  let indexStat: fs.Stats;
  try {
    indexStat = await fs.promises.stat(indexPath);
  } catch {
    sendPlain(res, 404, "Not found");
    return;
  }

  if (!indexStat.isFile()) {
    sendPlain(res, 404, "Not found");
    return;
  }

  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-cache",
    "Content-Security-Policy": STATIC_CSP,
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
  });

  const stream = fs.createReadStream(indexPath);
  stream.on("error", (err: NodeJS.ErrnoException) => {
    increment("daemon.static.read_error", { code: err.code ?? "unknown" });
    if (!res.headersSent) {
      sendPlain(res, 500, "Internal server error");
    } else {
      res.destroy();
    }
  });
  stream.pipe(res);
  increment("daemon.static.served");
}
