// Issue #1708 (specs/self-serve-purge-design.md D5, D6, §4.4; invariant P5):
// the pure half of the purge set.
//
//   documentLineage      the lives that are the same document as a deleted
//                        file, back through renames and restores — or a
//                        refusal, because a purge takes a whole set or nothing
//   lifeFate             what becomes of a life going FORWARD, with the hop
//                        limit told apart from a real wall
//   purgeCandidateFrom   the decision both backends share
//
// A fake `LifeRowSource` over a hand-built list of rows; no backend. The two
// backends are held to the same answers by the shared backend contract
// (test/helpers/version-backend-contract.ts, cases E6 to E9).

import { describe, expect, it } from "vitest";
import {
  documentAncestry,
  documentLineage,
  lifeFate,
  lifeReadable,
  MAX_HOPS,
} from "@draftmesh/engine/version/life-readability";
import type { LifeRow, LifeRowSource } from "@draftmesh/engine/version/life-readability";
import { purgeCandidateFrom } from "@draftmesh/engine/version/purge-candidate";
import type { LifeVersionStats, PurgeCandidateRows } from "@draftmesh/engine/version/purge-candidate";
import type { Tombstone } from "@draftmesh/engine/version/backend";

/** A workspace's `document` rows, built one commit at a time. */
class Lives {
  readonly rows: LifeRow[] = [];
  #seq = 0;
  #n = 0;

  #commit(): { seq: number; id: string } {
    this.#seq += 1;
    return { seq: this.#seq, id: `c${this.#seq}` };
  }

  #row(path: string, sha: string, kind: string, at: { seq: number; id: string }): LifeRow {
    this.#n += 1;
    const row: LifeRow = {
      id: `d${String(this.#n).padStart(3, "0")}`,
      path,
      createdSeq: at.seq,
      deletedSeq: null,
      createdKind: kind,
      createdCommitId: at.id,
      endKind: null,
      deletedCommitId: null,
      firstSha: sha,
      lastSha: sha,
      endedAt: null,
    };
    this.rows.push(row);
    return row;
  }

  #end(row: LifeRow, kind: string, at: { seq: number; id: string }): void {
    row.deletedSeq = at.seq;
    row.endKind = kind;
    row.deletedCommitId = at.id;
    row.endedAt = new Date(Date.UTC(2026, 10, 25, 0, 0, at.seq)).toISOString();
  }

  create(path: string, sha: string, kind = "save"): LifeRow {
    return this.#row(path, sha, kind, this.#commit());
  }

  edit(row: LifeRow, sha: string): void {
    this.#commit();
    row.lastSha = sha;
  }

  /** One rename-kind commit: `from` ends, a row at `to` begins with its bytes. `extra` rows ride the same commit. */
  rename(from: LifeRow, to: string, extra: Array<{ path: string; sha: string }> = []): LifeRow {
    const at = this.#commit();
    this.#end(from, "rename", at);
    const moved = this.#row(to, from.lastSha, "rename", at);
    for (const e of extra) this.#row(e.path, e.sha, "rename", at);
    return moved;
  }

  /** Two sources renamed away in ONE rename-kind commit that creates one row. */
  renameTwoInto(a: LifeRow, b: LifeRow, to: string): LifeRow {
    const at = this.#commit();
    this.#end(a, "rename", at);
    this.#end(b, "rename", at);
    return this.#row(to, a.lastSha, "rename", at);
  }

  /** A move WITHOUT a rename: one `kind` commit ends `from` and creates a row at `to` with its bytes. */
  moveAs(kind: string, from: LifeRow, to: string): LifeRow {
    const at = this.#commit();
    this.#end(from, kind, at);
    return this.#row(to, from.lastSha, kind, at);
  }

  end(row: LifeRow, kind: "delete" | "takedown" | "save" = "delete"): LifeRow {
    this.#end(row, kind, this.#commit());
    return row;
  }

  /** A restore: a rollback-kind commit re-creates `of`'s path with its final bytes. */
  restore(of: LifeRow): LifeRow {
    return this.#row(of.path, of.lastSha, "rollback", this.#commit());
  }

  /** The source over every row but `hidden` (what a purge sees when a takedown seals those). */
  source(hidden: ReadonlySet<string> = new Set()): LifeRowSource {
    const open = (rows: LifeRow[]): LifeRow[] => rows.filter((r) => !hidden.has(r.id));
    return {
      rowsOfPath: async (path) => open(this.rows.filter((r) => r.path === path)),
      rowsCreatedBy: async (commitId) => open(this.rows.filter((r) => r.createdCommitId === commitId)),
      rowsEndedBy: async (commitId) => open(this.rows.filter((r) => r.deletedCommitId === commitId)),
    };
  }
}

const ids = (rows: readonly LifeRow[]): string[] => rows.map((r) => r.id);

/** `documentLineage`'s set as sorted ids, or its refusal. */
async function lineage(target: LifeRow, source: LifeRowSource): Promise<string[] | string> {
  const found = await documentLineage(target, source);
  if (!found.ok) return found.reason;
  expect(found.lives[0], "the target is first").toBe(target);
  expect(new Set(ids(found.lives)).size, "no life twice").toBe(found.lives.length);
  return ids(found.lives).sort();
}

describe("documentLineage (#1708, spec D5)", () => {
  it("a file created where it was deleted is its own whole set", async () => {
    const w = new Lives();
    const a = w.create("a.md", "s1");
    w.edit(a, "s2");
    w.end(a);
    expect(await lineage(a, w.source())).toEqual([a.id]);
    const imported = w.end(w.create("b.md", "s9", "import"));
    expect(await lineage(imported, w.source())).toEqual([imported.id]);
  });

  it("follows a rename chain back to where the document began", async () => {
    const w = new Lives();
    const a = w.create("a.md", "s1");
    w.edit(a, "s2");
    const b = w.rename(a, "b.md");
    w.edit(b, "s3");
    const c = w.rename(b, "dir/c.md");
    w.end(c);
    expect(await lineage(c, w.source())).toEqual([a.id, b.id, c.id]);
  });

  it("follows a restore back, and a restore of a restore", async () => {
    const w = new Lives();
    const first = w.create("a.md", "s1");
    w.end(first);
    const second = w.restore(first);
    w.edit(second, "s2");
    w.end(second);
    const third = w.restore(second);
    w.end(third);
    expect(await lineage(third, w.source())).toEqual([first.id, second.id, third.id]);
    // Asked at the middle life, only what came BEFORE it: never forward.
    expect(await lineage(second, w.source())).toEqual([first.id, second.id]);
  });

  it("takes EVERY earlier deleted life the restore could be of, where the takedown's walk takes the newest", async () => {
    const w = new Lives();
    // Two deleted files at one name with identical final bytes, then a restore.
    const older = w.end(w.create("a.md", "s1"));
    const newer = w.end(w.create("a.md", "s1"));
    const back = w.end(w.restore(newer));
    // The wall reads both as leading to the restored life…
    const whileLive = { ...back, deletedSeq: null, endKind: null, deletedCommitId: null };
    const live: LifeRowSource = {
      ...w.source(),
      rowsOfPath: async (path) => (await w.source().rowsOfPath(path)).map((r) => (r.id === back.id ? whileLive : r)),
    };
    expect(await lifeReadable(older, live)).toBe(true);
    expect(await lifeReadable(newer, live)).toBe(true);
    // …so both are the document a purge of it erases.
    expect(await lineage(back, w.source())).toEqual([older.id, newer.id, back.id]);
    expect(ids((await documentAncestry(back, w.source())).lives)).toEqual([newer.id]);
  });

  it("an earlier file of the same name is a different document: different bytes, a save with the same bytes, a life renamed away", async () => {
    const w = new Lives();
    // Different bytes.
    const old = w.end(w.create("a.md", "old"));
    const fresh = w.end(w.create("a.md", "new"));
    expect(await lineage(fresh, w.source())).toEqual([fresh.id]);
    // The same bytes, but created by a save: not a restore.
    const again = w.end(w.create("a.md", "old"));
    expect(await lineage(again, w.source())).toEqual([again.id]);
    // A restore does not reach a life that was RENAMED away with those bytes
    // (it lives on at its destination), nor one that ended after it began.
    const moved = w.create("b.md", "bb");
    const dest = w.rename(moved, "elsewhere.md");
    const gone = w.end(w.create("b.md", "bb"));
    const back = w.end(w.restore(gone));
    expect(await lineage(back, w.source())).toEqual([gone.id, back.id]);
    expect(dest.deletedSeq).toBeNull();
    expect(old.id).not.toBe(fresh.id);
  });

  it("follows a restore and then the rename behind it, and a rename and then the restore behind it", async () => {
    const w = new Lives();
    const a = w.create("a.md", "s1");
    const b = w.rename(a, "b.md");
    w.end(b);
    const b2 = w.restore(b);
    const c = w.rename(b2, "c.md");
    w.end(c);
    expect(await lineage(c, w.source())).toEqual([a.id, b.id, b2.id, c.id]);
  });

  it("a move written as a delete and an add under another kind is not a step, and not a refusal", async () => {
    const w = new Lives();
    const a = w.create("a.md", "s1");
    const b = w.moveAs("save", a, "b.md");
    w.end(b);
    expect(await lineage(b, w.source())).toEqual([b.id]);
  });

  it("a rename-kind commit that moved nothing into the row: the document began there", async () => {
    const w = new Lives();
    const a = w.create("a.md", "s1");
    w.rename(a, "b.md", [{ path: "beside.md", sha: "other" }]);
    const beside = w.rows.find((r) => r.path === "beside.md")!;
    w.end(beside);
    expect(await lineage(beside, w.source())).toEqual([beside.id]);
  });

  it("refuses `ambiguous` when a rename cannot be resolved to one source", async () => {
    // Twin destinations: which one the source became cannot be known.
    const twins = new Lives();
    const t = twins.create("t.md", "tw");
    const t2 = twins.rename(t, "t2.md", [{ path: "t3.md", sha: "tw" }]);
    twins.end(t2);
    expect(await lineage(t2, twins.source())).toBe("ambiguous");

    // Two sources with the moved bytes into one destination.
    const two = new Lives();
    const s1 = two.create("s1.md", "same");
    const s2 = two.create("s2.md", "same");
    const m = two.renameTwoInto(s1, s2, "m.md");
    two.end(m);
    expect(await lineage(m, two.source())).toBe("ambiguous");

    // The ambiguity is found wherever in the set it sits, not only at the target.
    const deep = new Lives();
    const d1 = deep.create("d1.md", "dd");
    const d2 = deep.create("d2.md", "dd");
    const dm = deep.renameTwoInto(d1, d2, "dm.md");
    deep.edit(dm, "d3");
    const moved = deep.rename(dm, "moved.md");
    deep.end(moved);
    const back = deep.end(deep.restore(moved));
    expect(await lineage(back, deep.source())).toBe("ambiguous");

    // A rename-created row that does not name its commit cannot be followed.
    const blind = new Lives();
    const b1 = blind.create("b1.md", "bb");
    const b2 = blind.rename(b1, "b2.md");
    blind.end(b2);
    expect(await lineage({ ...b2, createdCommitId: undefined }, blind.source())).toBe("ambiguous");
  });

  it(`takes ${MAX_HOPS} lives and refuses \`too_long\` at one more`, async () => {
    const chain = async (renames: number) => {
      const w = new Lives();
      let current = w.create("n0.md", "s");
      for (let i = 1; i <= renames; i++) current = w.rename(current, `n${i}.md`);
      w.end(current);
      return lineage(current, w.source());
    };
    const full = await chain(MAX_HOPS - 1);
    expect(Array.isArray(full) && full.length).toBe(MAX_HOPS);
    expect(await chain(MAX_HOPS)).toBe("too_long");

    // Width counts as well as depth: one restore of many identical deleted files.
    const wide = new Lives();
    for (let i = 0; i < MAX_HOPS; i++) wide.end(wide.create("a.md", "same"));
    const newest = wide.rows[wide.rows.length - 1]!;
    const back = wide.end(wide.restore(newest));
    expect(await lineage(back, wide.source())).toBe("too_long");
  });

  it("a life the source hides is never taken and never walked through", async () => {
    const w = new Lives();
    const a = w.create("a.md", "s1");
    const b = w.rename(a, "b.md");
    w.end(b);
    const b2 = w.restore(b);
    const c = w.rename(b2, "c.md");
    w.end(c);
    // b (and with it everything only b leads back to) is out of sight.
    expect(await lineage(c, w.source(new Set([b.id])))).toEqual([b2.id, c.id]);
    // Hiding the rename source ends the walk at the destination.
    expect(await lineage(c, w.source(new Set([b2.id])))).toEqual([c.id]);
    // A hidden second claimant leaves one source, as if it were not there.
    const two = new Lives();
    const s1 = two.create("s1.md", "same");
    const s2 = two.create("s2.md", "same");
    const m = two.renameTwoInto(s1, s2, "m.md");
    two.end(m);
    expect(await lineage(m, two.source(new Set([s2.id])))).toEqual([s1.id, m.id]);
  });
});

describe("lifeFate (#1708, spec D6)", () => {
  it("says live, walled or too_long, and agrees with lifeReadable wherever the walk is not cut", async () => {
    const w = new Lives();
    const live = w.create("live.md", "l");
    const deleted = w.end(w.create("gone.md", "g"));
    const renamedLive = w.create("r.md", "r");
    w.rename(renamedLive, "r2.md");
    const renamedGone = w.create("x.md", "x");
    w.end(w.rename(renamedGone, "x2.md"));
    const restored = w.end(w.create("y.md", "y"));
    w.restore(restored);
    const restoredGone = w.end(w.create("z.md", "z"));
    w.end(w.restore(restoredGone));
    const twins = w.create("t.md", "t");
    w.rename(twins, "t2.md", [{ path: "t3.md", sha: "t" }]);

    const source = w.source();
    expect(await lifeFate(live, source)).toBe("live");
    expect(await lifeFate(deleted, source)).toBe("walled");
    expect(await lifeFate(renamedLive, source)).toBe("live");
    expect(await lifeFate(renamedGone, source)).toBe("walled");
    expect(await lifeFate(restored, source)).toBe("live");
    expect(await lifeFate(restoredGone, source)).toBe("walled");
    // Twin destinations, both live: no one destination, so walled (B-3).
    expect(await lifeFate(twins, source)).toBe("walled");
    for (const row of w.rows) {
      expect(await lifeFate(row, source), row.id).toBe((await lifeReadable(row, source)) ? "live" : "walled");
    }
  });

  it("a way forward cut at the hop limit is too_long, never walled: past it the document may be live", async () => {
    const w = new Lives();
    const first = w.create("n0.md", "s");
    let current = first;
    for (let i = 1; i <= MAX_HOPS + 1; i++) current = w.rename(current, `n${i}.md`);
    // The chain ends LIVE, more than MAX_HOPS renames from its first life.
    const source = w.source();
    expect(await lifeReadable(first, source)).toBe(false); // a read fails closed…
    expect(await lifeFate(first, source)).toBe("too_long"); // …a purge must not read that as walled
    // Within the limit of the live end it is simply live.
    expect(await lifeFate(w.rows[2]!, source)).toBe("live");
    // And a chain that long that ends deleted is still not PROVEN walled from its start.
    w.end(current);
    expect(await lifeFate(first, w.source())).toBe("too_long");
    expect(await lifeFate(w.rows[2]!, w.source())).toBe("walled");
  });

  it("a live branch outranks a cut one", async () => {
    const w = new Lives();
    const origin = w.end(w.create("a.md", "s"));
    // Restore 1: renamed away more than MAX_HOPS times (cut).
    let far = w.restore(origin);
    far = w.rename(far, "far0.md");
    for (let i = 1; i <= MAX_HOPS + 1; i++) far = w.rename(far, `far${i}.md`);
    w.end(far);
    expect(await lifeFate(origin, w.source())).toBe("too_long");
    // Restore 2: lives.
    w.restore(origin);
    expect(await lifeFate(origin, w.source())).toBe("live");
  });
});

describe("purgeCandidateFrom (#1708, spec §4.4)", () => {
  /** A tombstone for `row` as a backend would list it. */
  const tombstoneOf = (row: LifeRow): Tombstone => ({
    path: row.path,
    deleteVersionId: row.deletedCommitId!,
    deletedAt: row.endedAt!,
    deletedBy: { name: "Ada", email: "ada@example.com" },
    lastVersionId: `v-${row.id}`,
    contentId: row.lastSha,
    bytes: 1,
    encoding: "text",
    endsLatestLife: true,
  });
  const statsOf = (w: Lives, hidden: ReadonlySet<string> = new Set()): PurgeCandidateRows["stats"] => {
    return async (wanted) => {
      const out = new Map<string, LifeVersionStats>();
      for (const row of w.rows) {
        if (!wanted.includes(row.id) || hidden.has(row.id)) continue;
        out.set(row.id, { versions: 1, bytes: 10, firstVersionAt: "2026-11-25T00:00:00.000Z", lastVersionAt: "2026-11-25T00:00:01.000Z" });
      }
      return out;
    };
  };
  const rowsOf = (w: Lives, target: LifeRow | undefined, sealed: ReadonlySet<string> = new Set()): PurgeCandidateRows => ({
    tombstone: async () => (target === undefined ? undefined : tombstoneOf(target)),
    all: w.source(),
    purgeable: w.source(sealed),
    stats: statsOf(w, sealed),
  });

  it("refuses in order: live, no tombstone, stale tombstone", async () => {
    const w = new Lives();
    const gone = w.end(w.create("a.md", "s1"));
    expect(await purgeCandidateFrom("a.md", "nope", rowsOf(w, gone))).toEqual({ ok: false, reason: "stale_tombstone" });
    expect(await purgeCandidateFrom("a.md", gone.deletedCommitId!, rowsOf(w, undefined))).toEqual({
      ok: false,
      reason: "no_tombstone",
    });
    // A file lives there: refused before the tombstone is even looked at.
    w.create("a.md", "s2");
    expect(await purgeCandidateFrom("a.md", gone.deletedCommitId!, rowsOf(w, gone))).toEqual({ ok: false, reason: "live" });
  });

  it("describes the set target first, then nearest first, with what remains at the name", async () => {
    const w = new Lives();
    const unrelated = w.end(w.create("b.md", "zz"));
    const a = w.create("a.md", "s1");
    const b = w.rename(a, "b.md");
    w.end(b);
    const res = await purgeCandidateFrom("b.md", b.deletedCommitId!, rowsOf(w, b));
    expect(res).toEqual({
      ok: true,
      candidate: {
        path: "b.md",
        deleteVersionId: b.deletedCommitId,
        documents: [
          expect.objectContaining({ id: b.id, path: "b.md", createdSeq: b.createdSeq, deletedSeq: b.deletedSeq, versions: 1, bytes: 10 }),
          expect.objectContaining({ id: a.id, path: "a.md", createdSeq: a.createdSeq, deletedSeq: a.deletedSeq }),
        ],
        finalContentId: "s1",
        earlierDeletedAtPath: true,
      },
    });
    expect(unrelated.deletedSeq).toBeLessThan(b.createdSeq);
  });

  it("refuses `leads_to_live` over `too_long`, and `too_long` when a way forward is cut", async () => {
    // origin is deleted and restored twice: once into the target (edited,
    // deleted), once into a branch renamed away past the hop limit.
    const w = new Lives();
    const origin = w.end(w.create("a.md", "s"));
    const target = w.restore(origin);
    w.edit(target, "s2");
    w.end(target);
    let far = w.restore(origin);
    far = w.rename(far, "far0.md");
    for (let i = 1; i <= MAX_HOPS + 1; i++) far = w.rename(far, `far${i}.md`);
    const id = target.deletedCommitId!;
    // The far branch still lives: but it is out of reach of the walk.
    expect(await purgeCandidateFrom("a.md", id, rowsOf(w, target))).toEqual({ ok: false, reason: "too_long" });
    // A third restore that plainly lives elsewhere: live outranks the cut.
    const third = w.restore(origin);
    w.rename(third, "third.md");
    expect(await purgeCandidateFrom("a.md", id, rowsOf(w, target))).toEqual({ ok: false, reason: "leads_to_live" });
  });

  it("a sealed life is never in the set and never counted, but the wall still sees it", async () => {
    // origin (deleted) was restored twice: into `sealedBranch`, renamed to
    // e.md, and into the target. A takedown of e.md seals e.md, the branch
    // and origin.
    const w = new Lives();
    const origin = w.end(w.create("p.md", "x"));
    const branch = w.restore(origin);
    const e = w.rename(branch, "e.md");
    const target = w.restore(origin);
    w.edit(target, "y");
    w.end(target);
    const id = target.deletedCommitId!;

    // Unsealed, the set is {target, origin} and origin leads to the live e.md.
    expect(await purgeCandidateFrom("p.md", id, rowsOf(w, target))).toEqual({ ok: false, reason: "leads_to_live" });

    // Disabled: e.md ends by the takedown; it, the branch and origin are sealed.
    w.end(e, "takedown");
    const sealed = new Set([origin.id, branch.id, e.id]);
    const res = await purgeCandidateFrom("p.md", id, rowsOf(w, target, sealed));
    expect(res.ok && res.candidate.documents.map((d) => d.id)).toEqual([target.id]);
    expect(res.ok && res.candidate.earlierDeletedAtPath).toBe(false);

    // The wall is judged over EVERY row: a set member that leads, through a
    // sealed life, to something live is still refused.
    const v = new Lives();
    const first = v.end(v.create("q.md", "x"));
    const hiddenRestore = v.restore(first);
    v.rename(hiddenRestore, "live.md");
    const second = v.restore(first);
    v.edit(second, "y");
    v.end(second);
    const hidden = new Set([hiddenRestore.id]);
    expect(await purgeCandidateFrom("q.md", second.deletedCommitId!, rowsOf(v, second, hidden))).toEqual({
      ok: false,
      reason: "leads_to_live",
    });
  });

  it("throws, rather than guess, when the rows contradict the tombstone that named them", async () => {
    const w = new Lives();
    const gone = w.end(w.create("a.md", "s1"));
    const id = gone.deletedCommitId!;
    // The tombstone names a life the purge cannot see (sealed after the list was read).
    await expect(purgeCandidateFrom("a.md", id, rowsOf(w, gone, new Set([gone.id])))).rejects.toThrow(/names 0 lives/);
    // Its final bytes are not the life's.
    const lying: PurgeCandidateRows = { ...rowsOf(w, gone), tombstone: async () => ({ ...tombstoneOf(gone), contentId: "other" }) };
    await expect(purgeCandidateFrom("a.md", id, lying)).rejects.toThrow(/disagree on the final bytes/);
    // A life of the set has no version rows.
    const empty: PurgeCandidateRows = { ...rowsOf(w, gone), stats: async () => new Map() };
    await expect(purgeCandidateFrom("a.md", id, empty)).rejects.toThrow(/no ended versions/);
  });
});
