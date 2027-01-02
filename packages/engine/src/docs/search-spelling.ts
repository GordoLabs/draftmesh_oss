// Forgiving a typo in a search query, with the searched documents themselves as
// the dictionary: a word that occurs in none of them is replaced by the closest
// word that does occur. So names, jargon and every language work, and nothing is
// ever suggested that would find nothing.

/** Typos allowed for a word of this length. Short words have too many neighbours. */
function allowedTypos(length: number): number {
  return length < 4 ? 0 : length < 8 ? 1 : 2;
}

/**
 * Edits (insert, delete, replace, swap two neighbours) from `a` to `b`, or
 * `max + 1` as soon as it is certain to be more than `max`.
 */
export function typoDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let beforeLast: number[] = [];
  let last = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    let best = i;
    for (let j = 1; j <= b.length; j += 1) {
      const same = a[i - 1] === b[j - 1];
      let cost = Math.min(last[j]! + 1, row[j - 1]! + 1, last[j - 1]! + (same ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        cost = Math.min(cost, beforeLast[j - 2]! + 1);
      }
      row.push(cost);
      if (cost < best) best = cost;
    }
    if (best > max) return max + 1;
    beforeLast = last;
    last = row;
  }
  return last[b.length]!;
}

export interface SpellingCorrector {
  /** False when no word is long enough to correct: skip the reading altogether. */
  worthTrying: boolean;
  /** Take in one document's lowercased text. */
  read(text: string): void;
  /** The corrected query, or null when nothing could be (or had to be) corrected. */
  corrected(): string | null;
}

/** `terms` are lowercased query words. */
export function createSpellingCorrector(terms: readonly string[]): SpellingCorrector {
  const states = [...new Set(terms)].map((term) => ({
    term,
    max: allowedTypos(term.length),
    known: false,
    /** word → how many documents use it */
    near: new Map<string, { distance: number; docs: number }>(),
  }));
  return {
    worthTrying: states.some((state) => state.max > 0),
    read(text) {
      const open = states.filter((state) => {
        if (!state.known && text.includes(state.term)) state.known = true;
        return !state.known && state.max > 0;
      });
      if (open.length === 0) return;
      for (const word of new Set(text.match(/[\p{L}\p{N}]+/gu) ?? [])) {
        for (const { term, max, near } of open) {
          const seen = near.get(word);
          if (seen !== undefined) {
            seen.docs += 1;
            continue;
          }
          const distance = typoDistance(term, word, max);
          if (distance <= max) near.set(word, { distance, docs: 1 });
        }
      }
    },
    corrected() {
      const replaced = new Map<string, string>();
      for (const { term, known, near } of states) {
        if (known) continue;
        // Closest first, then the word more documents use, then a stable order.
        const best = [...near].sort(
          ([a, x], [b, y]) => x.distance - y.distance || y.docs - x.docs || (a < b ? -1 : 1)
        )[0];
        if (best === undefined) return null;
        replaced.set(term, best[0]);
      }
      return replaced.size === 0 ? null : terms.map((term) => replaced.get(term) ?? term).join(" ");
    },
  };
}
