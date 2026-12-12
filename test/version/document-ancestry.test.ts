// Issue #1713 (specs/copyright-takedown-disable-design.md D4, 5.2; invariant
// I15): `documentAncestry` — the lives a document HAS BEEN, followed back
// through renames and restores, which is what a copyright takedown seals. A
// fake `LifeRowSource` over a hand-built list of rows; no backend.

import { describe, expect, it } from "vitest";
import { documentAncestry } from "@draftmesh/engine/version/life-readability";
import type { LifeRow, LifeRowSource } from "@draftmesh/engine/version/life-readability";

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
      id: `d${this.#n}`,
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

  /** A move WITHOUT a rename: one `kind` commit ends `from` and creates a row at `to` with `sha` (default: its bytes). */
  moveAs(kind: string, from: LifeRow, to: string, sha: string = from.lastSha): LifeRow {
    const at = this.#commit();
    this.#end(from, kind, at);
    return this.#row(to, sha, kind, at);
  }

  end(row: LifeRow, kind: "delete" | "takedown"): void {
    this.#end(row, kind, this.#commit());
  }

  /** A restore: a rollback-kind commit re-creates `of`'s path with its final bytes. */
  restore(of: LifeRow): LifeRow {
    return this.#row(of.path, of.lastSha, "rollback", this.#commit());
  }

  source(): LifeRowSource {
    return {
      rowsOfPath: async (path) => this.rows.filter((r) => r.path === path),
      rowsCreatedBy: async (commitId) => this.rows.filter((r) => r.createdCommitId === commitId),
      rowsEndedBy: async (commitId) => this.rows.filter((r) => r.deletedCommitId === commitId),
    };
  }
}

const ids = (rows: readonly LifeRow[]): string[] => rows.map((r) => r.id);

describe("documentAncestry (#1713, I15)", () => {
  it("a document created where it is has no ancestry", async () => {
    const w = new Lives();
    const a = w.create("a.md", "s1");
    w.edit(a, "s2");
    expect(await documentAncestry(a, w.source())).toEqual({ lives: [], truncated: false });
    // An import or any other creating kind is a beginning too.
    const imported = w.create("b.md", "s9", "import");
    expect(await documentAncestry(imported, w.source())).toEqual({ lives: [], truncated: false });
  });

  it("follows a rename chain, nearest first", async () => {
    const w = new Lives();
    const a = w.create("a.md", "s1");
    w.edit(a, "s2");
    const b = w.rename(a, "b.md");
    w.edit(b, "s3");
    const c = w.rename(b, "dir/c.md");
    const found = await documentAncestry(c, w.source());
    expect(ids(found.lives)).toEqual([b.id, a.id]);
    expect(found.truncated).toBe(false);
  });

  it("follows a restore chain: a deleted file restored, deleted again and restored again", async () => {
    const w = new Lives();
    const first = w.create("a.md", "s1");
    w.end(first, "delete");
    const second = w.restore(first);
    w.edit(second, "s2");
    w.end(second, "delete");
    const third = w.restore(second);
    const found = await documentAncestry(third, w.source());
    expect(ids(found.lives)).toEqual([second.id, first.id]);
    expect(found.truncated).toBe(false);
  });

  it("follows a document a takedown ended and a restore brought back", async () => {
    const w = new Lives();
    const first = w.create("a.md", "s1");
    w.end(first, "takedown");
    const back = w.restore(first);
    expect(ids((await documentAncestry(back, w.source())).lives)).toEqual([first.id]);
  });

  it("follows renames and restores mixed: created, renamed, deleted, restored, renamed", async () => {
    const w = new Lives();
    const a = w.create("a.md", "s1");
    w.edit(a, "s2");
    const b = w.rename(a, "b.md");
    w.edit(b, "s3");
    w.end(b, "delete");
    const b2 = w.restore(b);
    w.edit(b2, "s4");
    const c = w.rename(b2, "c.md");
    // An unrelated document beside it is never an ancestor.
    w.create("other.md", "s4");
    const found = await documentAncestry(c, w.source());
    expect(ids(found.lives)).toEqual([b2.id, b.id, a.id]);
    expect(found.truncated).toBe(false);
  });

  it("a restore takes the NEWEST earlier life with its bytes, and never one that was renamed away", async () => {
    const w = new Lives();
    // X is deleted at p.md. Y is then created there with the same bytes and
    // renamed away: its old life at p.md is newer than X's, but a restore
    // never brings a renamed life back.
    const x = w.create("p.md", "same");
    w.end(x, "delete");
    const y = w.create("p.md", "same");
    w.rename(y, "q.md");
    const restored = w.restore(x);
    expect(ids((await documentAncestry(restored, w.source())).lives)).toEqual([x.id]);

    // Two deleted lives with the same bytes: the newer is the one restored.
    const v = new Lives();
    const older = v.create("p.md", "same");
    v.end(older, "delete");
    const newer = v.create("p.md", "same");
    v.end(newer, "delete");
    const back = v.restore(newer);
    expect(ids((await documentAncestry(back, v.source())).lives)).toEqual([newer.id]);
  });

  it("a restore whose bytes match no earlier life, and a later life, are not steps", async () => {
    const w = new Lives();
    const gone = w.create("a.md", "s1");
    w.end(gone, "delete");
    // A rollback-kind row with other bytes is not a restore of `gone`.
    const other = w.create("a.md", "different", "rollback");
    expect(await documentAncestry(other, w.source())).toEqual({ lives: [], truncated: false });
    // A life that ended AFTER the row began is never its ancestor.
    w.end(other, "delete");
    expect(ids((await documentAncestry(gone, w.source())).lives)).toEqual([]);
  });

  it("a plain version rollback of a live document is not a step", async () => {
    const w = new Lives();
    const a = w.create("a.md", "s1");
    w.edit(a, "s2");
    w.edit(a, "s1"); // a rollback-kind commit that wrote a version, not a row
    expect(await documentAncestry(a, w.source())).toEqual({ lives: [], truncated: false });
  });

  it("two sources claiming one rename step: stops there and reports truncation", async () => {
    const w = new Lives();
    const start = w.create("start.md", "s0");
    const mid = w.rename(start, "mid.md");
    w.edit(mid, "same");
    const twin = w.create("twin.md", "same");
    const merged = w.renameTwoInto(mid, twin, "merged.md");
    const found = await documentAncestry(merged, w.source());
    // Neither candidate is taken, so nothing before the step is reached.
    expect(found).toEqual({ lives: [], truncated: true });
    // The same ambiguity one hop back keeps what was followed before it.
    const moved = w.rename(merged, "moved.md");
    const again = await documentAncestry(moved, w.source());
    expect(ids(again.lives)).toEqual([merged.id]);
    expect(again.truncated).toBe(true);
  });

  it("a rename commit that also created a same-bytes file: the source is not provably this row's, so truncation is reported", async () => {
    const w = new Lives();
    const a = w.create("a.md", "s1");
    // The retired git replay stamped `rename` on batched pushes (B-3): the
    // commit that ended a.md created b.md AND another file with those bytes.
    const b = w.rename(a, "b.md", [{ path: "copy.md", sha: "s1" }]);
    expect(await documentAncestry(b, w.source())).toEqual({ lives: [], truncated: true });
  });

  it("a rename-kind row with no source at all (a replayed batch) is a beginning, not a truncation", async () => {
    const w = new Lives();
    const lone = w.create("new.md", "s1", "rename");
    expect(await documentAncestry(lone, w.source())).toEqual({ lives: [], truncated: false });
    // A source whose bytes differ is not a candidate either.
    const src = w.create("src.md", "s2");
    const dst = w.rename(src, "dst.md");
    dst.firstSha = "edited-in-the-rename";
    expect(await documentAncestry(dst, w.source())).toEqual({ lives: [], truncated: false });
  });

  it("a move written as a delete and an add under another kind is not followed, and is reported as truncation", async () => {
    // One `save` (or `import`) commit ended old.md and created new.md with
    // its bytes. Nothing proves the two are one document, so the walk does
    // not take the step; the operator is told an earlier name may exist.
    for (const kind of ["save", "import", "delete"]) {
      const w = new Lives();
      const old = w.create("old.md", "s1");
      const moved = w.moveAs(kind, old, "new.md");
      expect(await documentAncestry(moved, w.source()), kind).toEqual({ lives: [], truncated: true });
      // One hop on, the rename is followed and the move behind it reported.
      const renamed = w.rename(moved, "newer.md");
      const found = await documentAncestry(renamed, w.source());
      expect(ids(found.lives), kind).toEqual([moved.id]);
      expect(found.truncated, kind).toBe(true);
    }

    // Other bytes, or the same name (a commit never ends and begins one path,
    // but replayed history did): a beginning, not a move.
    const w = new Lives();
    const gone = w.create("gone.md", "s1");
    expect(await documentAncestry(w.moveAs("save", gone, "fresh.md", "s2"), w.source())).toEqual({
      lives: [],
      truncated: false,
    });
    const same = w.create("same.md", "s3");
    expect(await documentAncestry(w.moveAs("save", same, "same.md"), w.source())).toEqual({
      lives: [],
      truncated: false,
    });
    // A restore whose commit also ended a same-bytes file elsewhere, with no
    // earlier life of its own to restore: reported too.
    const elsewhere = w.create("elsewhere.md", "s4");
    expect(await documentAncestry(w.moveAs("rollback", elsewhere, "back.md"), w.source())).toEqual({
      lives: [],
      truncated: true,
    });
  });

  it("64 hops are followed in full; a 65th is reported as truncation", async () => {
    const chain = (renames: number): { w: Lives; tip: LifeRow; all: LifeRow[] } => {
      const w = new Lives();
      const all: LifeRow[] = [w.create("n0.md", "s")];
      for (let i = 1; i <= renames; i++) all.push(w.rename(all[all.length - 1]!, `n${i}.md`));
      return { w, tip: all[all.length - 1]!, all };
    };

    const exact = chain(64);
    const full = await documentAncestry(exact.tip, exact.w.source());
    expect(full.lives).toHaveLength(64);
    expect(full.truncated).toBe(false);
    expect(ids(full.lives)).toEqual(ids(exact.all.slice(0, 64).reverse()));

    const over = chain(65);
    const cut = await documentAncestry(over.tip, over.w.source());
    expect(cut.lives).toHaveLength(64);
    expect(cut.truncated).toBe(true);
    // Nearest first: the one left out is the oldest.
    expect(ids(cut.lives)).toEqual(ids(over.all.slice(1, 65).reverse()));
  });
});
