/** See block-table-parse.mjs: the one anchored-block table implementation (#741 D13, #1642). */
export function parseBlockTable(text: string, shift: number): Int32Array;
/** See block-table-parse.mjs: the parse's flat, text-free outline for marker placement (#1642). */
export function parseRenderedOutline(text: string, shift: number): { nodes: Int32Array; types: string[] };
/** See block-table-parse.mjs: the flat outline back as the tree list placement walks. */
export function decodeRenderedOutline(nodes: Int32Array, types: readonly string[]): import("mdast").Root;
export const OUTLINE_STRIDE: number;
export const MAX_OUTLINE_DEPTH: number;
