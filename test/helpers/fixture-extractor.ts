// Issue #142 (spec D7): the fixture DocTextExtractor — proves the extraction
// seam end-to-end with zero parser dependencies. A fixture document is the
// 4-byte magic "DMFX" followed by a UTF-8 payload of `title\n\ntext`; wrong
// magic throws, which gives every suite its failure fixture for free. Tests
// register it for format "docx" — the real descriptor row #139 registered —
// on a TEST-SCOPED registry; production registries stay empty in #142.

import type { DocTextExtractor, ExtractedDocText } from "@draftmesh/engine/docs/extract";

export const FIXTURE_MAGIC = "DMFX";

/** Build the stored bytes of a fixture binary document. */
export function fixtureDocBytes(title: string, text: string): Uint8Array {
  return new TextEncoder().encode(`${FIXTURE_MAGIC}${title}\n\n${text}`);
}

/** Any bytes the fixture extractor refuses — the corrupt-document fixture. */
export function corruptDocBytes(): Uint8Array {
  return new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x89, 0xff, 0xfe, 0x00]);
}

export function createFixtureExtractor(): DocTextExtractor {
  return {
    async extract(bytes: Uint8Array): Promise<ExtractedDocText> {
      const decoded = new TextDecoder().decode(bytes);
      if (!decoded.startsWith(FIXTURE_MAGIC)) {
        throw new Error("not a DMFX fixture document");
      }
      const payload = decoded.slice(FIXTURE_MAGIC.length);
      const split = payload.indexOf("\n\n");
      if (split === -1) return { text: payload };
      return { title: payload.slice(0, split), text: payload.slice(split + 2) };
    },
  };
}

/** Resolves only after `delayMs` — the EXTRACT_TIMEOUT_MS fixture. */
export function createSlowExtractor(delayMs: number): DocTextExtractor {
  return {
    extract: (bytes) =>
      new Promise((resolve) =>
        setTimeout(() => resolve({ text: new TextDecoder().decode(bytes) }), delayMs)
      ),
  };
}

/** Emits `chars` characters regardless of input — the EXTRACT_MAX_CHARS fixture. */
export function createOversizedExtractor(chars: number): DocTextExtractor {
  return {
    async extract(): Promise<ExtractedDocText> {
      return { text: "x".repeat(chars) };
    },
  };
}
