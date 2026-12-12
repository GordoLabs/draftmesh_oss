import type { DaemonInfo } from "@draftmesh/contracts";
import type { SaveTrigger } from "./doc-save-store";

/** Compare the UTF-8 JSON envelope size, including its escaping and metadata. */
export const GZIP_SAVE_THRESHOLD_BYTES = 32 * 1024;

export interface EncodedSaveBody {
  body: string | Uint8Array<ArrayBuffer>;
  headers: Record<string, string>;
}

/**
 * Transport-only encoding: the JSON content and version remain identical.
 * Lifecycle flushes stay synchronous at their call site; this helper also
 * refuses compression for those triggers when called directly.
 */
export async function encodeSaveBody(
  json: string,
  options: {
    documentSaveGzip?: DaemonInfo["documentSaveGzip"];
    trigger?: SaveTrigger;
    signal?: AbortSignal;
  }
): Promise<EncodedSaveBody> {
  const plain: EncodedSaveBody = { body: json, headers: { "Content-Type": "application/json" } };
  const trigger = options.trigger ?? "manual";
  if (
    options.documentSaveGzip !== true ||
    (trigger !== "manual" && trigger !== "auto") ||
    options.signal?.aborted ||
    typeof CompressionStream === "undefined"
  ) return plain;

  try {
    const bytes = new TextEncoder().encode(json);
    if (bytes.byteLength <= GZIP_SAVE_THRESHOLD_BYTES) return plain;

    const stream = new Blob([bytes]).stream().pipeThrough(
      new CompressionStream("gzip"),
      { signal: options.signal }
    );
    const compressed = new Uint8Array(await new Response(stream).arrayBuffer());
    if (options.signal?.aborted || compressed.byteLength >= bytes.byteLength) return plain;
    return {
      body: compressed,
      headers: { "Content-Type": "application/json", "Content-Encoding": "gzip" },
    };
  } catch {
    // Compression is an optimization. An unavailable or failed implementation
    // must not prevent the existing JSON save; the caller still honors abort.
    return plain;
  }
}
