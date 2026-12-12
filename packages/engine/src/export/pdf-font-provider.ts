import type { OptionalPdfFontFamily } from "./pdf-font-manifest.js";

export interface OptionalPdfFontProvider {
  /** Return validated immutable bytes, or null when the optional pack is absent/invalid. Never downloads. */
  load(family: OptionalPdfFontFamily): Promise<Uint8Array | null>;
}
