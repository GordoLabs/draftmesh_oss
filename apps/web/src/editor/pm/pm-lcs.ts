// The LCS `serializeDocument` aligns top-level blocks with (pm-serialize.ts),
// in its own module so pm-splice.ts (#1451 U2) can align a container's
// children with the same tie-breaking without importing pm-serialize.ts
// back. Pair-for-pair identical to the original whole-table LCS; see `lcs`.

/**
 * #813: sparse edits can leave a huge middle even after prefix/suffix trimming.
 * Record Myers frontiers from the END of that window. A frontier says how far
 * an edit budget reaches along each reversed diagonal. Forward reconstruction
 * then asks whether deleting an original still admits the shortest path; this
 * preserves the table's exact delete-original-on-ties rule (including repeats).
 * Bound stored frontiers for wholesale replacement; the established table is
 * the correctness fallback, rather than guessing an alignment/source slice.
 */
function sparseLcs<T>(
  originals: readonly T[], currents: readonly T[], equal: (a: T, b: T) => boolean,
  oFrom: number, oTo: number, cFrom: number, cTo: number
): { pairs: Array<[number, number]>; exitO: number; exitC: number } | null {
  const n = oTo - oFrom;
  const m = cTo - cFrom;
  if (Math.abs(n - m) > 256) return null;
  const fronts: Map<number, number>[] = [];
  let distance = -1;
  for (let d = 0; d <= Math.min(n + m, 256); d++) {
    const front = new Map<number, number>();
    const previous = fronts[d - 1];
    for (let k = -d; k <= d; k += 2) {
      let x = d === 0 ? 0 : -1;
      if (previous) {
        const deletion = previous.get(k - 1);
        if (deletion !== undefined && deletion < n && deletion + 1 - k >= 0 && deletion + 1 - k <= m) {
          x = deletion + 1;
        }
        const insertion = previous.get(k + 1);
        if (insertion !== undefined && insertion - k >= 0 && insertion - k <= m) {
          x = Math.max(x, insertion);
        }
      }
      if (x < 0) continue;
      let y = x - k;
      while (x < n && y < m && equal(originals[oTo - 1 - x]!, currents[cTo - 1 - y]!)) {
        x++;
        y++;
      }
      front.set(k, x);
    }
    fronts.push(front);
    if (front.get(n - m) === n) {
      distance = d;
      break;
    }
  }
  if (distance < 0) return null;
  const pairs: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (equal(originals[oFrom + i]!, currents[cFrom + j]!)) {
      pairs.push([oFrom + i++, cFrom + j++]);
    } else {
      const remainingOriginals = n - i - 1;
      const remainingCurrents = m - j;
      const reaches = fronts[distance - 1]?.get(remainingOriginals - remainingCurrents);
      if (reaches !== undefined && reaches >= remainingOriginals) i++;
      else j++;
      distance--;
    }
  }
  return { pairs, exitO: oFrom + i, exitC: cFrom + j };
}

/**
 * The original whole-table LCS (pre-#499), now run over a window
 * `[oFrom, oTo) x [cFrom, cTo)`: an (n+1)x(m+1) DP of suffix-LCS lengths,
 * backtracked greedily from the window's first cell. Its exact tie-breaking
 * (take a match the moment one is available; otherwise step the original
 * index when `dp[i+1][j] >= dp[i][j+1]`) is what `alignBlocks` — and so every
 * byte `serializeDocument` emits — depends on, which is why `lcs` below must
 * reproduce its pairs exactly rather than find just any LCS. Also reports the
 * cell (absolute indices) where the backtrack stopped. Large windows first
 * try the exact sparse-edit path above, including the suffix replay window.
 */
function lcsTable<T>(
  originals: readonly T[],
  currents: readonly T[],
  equal: (a: T, b: T) => boolean,
  oFrom: number,
  oTo: number,
  cFrom: number,
  cTo: number
): { pairs: Array<[number, number]>; exitO: number; exitC: number } {
  const n = oTo - oFrom;
  const m = cTo - cFrom;
  if (n * m > 4096) {
    const sparse = sparseLcs(originals, currents, equal, oFrom, oTo, cFrom, cTo);
    if (sparse) return sparse;
  }
  // dp[i][j] = length of LCS of originals[oFrom+i..oTo) and currents[cFrom+j..cTo)
  const dp: number[][] = [];
  for (let i = 0; i <= n; i++) {
    dp.push(new Array<number>(m + 1).fill(0));
  }
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      const dpRowI = dp[i]!;
      const dpRowI1 = dp[i + 1]!;
      if (equal(originals[oFrom + i]!, currents[cFrom + j]!)) {
        dpRowI[j] = dpRowI1[j + 1]! + 1;
      } else {
        dpRowI[j] = Math.max(dpRowI1[j]!, dpRowI[j + 1]!);
      }
    }
  }

  const pairs: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (equal(originals[oFrom + i]!, currents[cFrom + j]!)) {
      pairs.push([oFrom + i, cFrom + j]);
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      i++;
    } else {
      j++;
    }
  }
  return { pairs, exitO: oFrom + i, exitC: cFrom + j };
}

/**
 * Longest common subsequence between `originals` and `currents` under
 * `equal`. Returns pairs of (originalIndex, currentIndex) in increasing order
 * of both indices — pair-for-pair IDENTICAL to `lcsTable` over both whole
 * lists (the pm-serialize tests keep that original as an oracle), without
 * its O(n*m) table over the whole document on every keystroke (#499: 1,200
 * blocks = 36 ms, 6,000 = 1 s, each cell a deep `node.eq`).
 *
 * Why trimming reproduces the whole-table pairs, not just "an" LCS:
 *  - Common PREFIX (length p). The whole-table backtrack starts at (0,0) and
 *    takes a match the moment one exists, so it pairs (k,k) for every k < p
 *    before it ever consults the table; from (p,p) on, its table values are
 *    LCS lengths of suffixes, which a table over the remainder reproduces.
 *  - Common SUFFIX S (length s; the middle window ends at a = n-s, b = m-s).
 *    LCS(X+S, Y+S) = LCS(X,Y) + s, so inside the closed box [p..a]x[p..b]
 *    every whole-table value is the middle-only value plus the constant s —
 *    the same comparisons, the same path — until the path leaves the box.
 *    Leaving at the corner (a,b), the rest is S against S: all diagonal.
 *    Leaving along row a at column j < b, the whole-table backtrack walks
 *    right (dp[a][j+1] = s beats dp[a+1][j] <= s-1) until some currents[j']
 *    (j' < b) equals originals[a] = S[0], and would take THAT match instead
 *    of S's own; symmetrically down column b. So that walk is replayed, and
 *    only when such an early match exists does the (rare) remaining
 *    sub-problem fall back to the table — which, being over suffixes,
 *    backtracks exactly as the whole-document table would from that cell.
 *
 * A typical single-block edit, with the editor seeded from the parse's own
 * doc (pm-editor.tsx), costs identity-short-circuited prefix/suffix scans
 * and a 1x1 table.
 */
export function lcs<T>(
  originals: readonly T[],
  currents: readonly T[],
  equal: (a: T, b: T) => boolean
): Array<[number, number]> {
  const n = originals.length;
  const m = currents.length;

  let p = 0;
  while (p < n && p < m && equal(originals[p]!, currents[p]!)) p++;
  let s = 0;
  while (s < n - p && s < m - p && equal(originals[n - 1 - s]!, currents[m - 1 - s]!)) s++;
  const a = n - s;
  const b = m - s;

  const pairs: Array<[number, number]> = [];
  for (let k = 0; k < p; k++) pairs.push([k, k]);

  const middle = lcsTable(originals, currents, equal, p, a, p, b);
  for (const pair of middle.pairs) pairs.push(pair);

  if (s > 0 && !(middle.exitO === a && middle.exitC === b)) {
    // Replay the boundary walk the whole-table backtrack would take, looking
    // for an early match against S[0] (see the doc comment above).
    if (middle.exitO === a) {
      for (let j = middle.exitC; j < b; j++) {
        if (equal(originals[a]!, currents[j]!)) {
          for (const pair of lcsTable(originals, currents, equal, a, n, j, m).pairs) pairs.push(pair);
          return pairs;
        }
      }
    } else {
      for (let i = middle.exitO; i < a; i++) {
        if (equal(originals[i]!, currents[b]!)) {
          for (const pair of lcsTable(originals, currents, equal, i, n, b, m).pairs) pairs.push(pair);
          return pairs;
        }
      }
    }
  }
  for (let k = 0; k < s; k++) pairs.push([a + k, b + k]);
  return pairs;
}
