// People a company's directory sent (directory_user), and the upgrade that adds the table.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import type { NewDirectoryUser } from "@draftmesh/platform/meta/meta-store";
import { openSqliteMetaStore } from "@draftmesh/platform/meta/sqlite-meta-store";

const ada: NewDirectoryUser = {
  userName: "ada", externalId: "1", email: "Ada@example.com", profile: { displayName: "Ada" }, active: true, memberId: null, disabledAt: null,
};
const page = { offset: 0, limit: 10 };

it("keeps one undeleted row per userName, in any case", async () => {
  const s = await openSqliteMetaStore(":memory:");
  const row = await s.directoryUsers.create(ada);
  expect(row).toMatchObject({ ...ada, email: "ada@example.com", deletedAt: null });
  await expect(s.directoryUsers.create({ ...ada, userName: "ADA" })).rejects.toMatchObject({ reason: "directory_user_name_taken" });
  await s.directoryUsers.update(row.id, { deletedAt: 5 });
  const next = await s.directoryUsers.create({ ...ada, userName: "ADA" });
  expect(await s.directoryUsers.list({ userName: "ada", ...page })).toEqual({ total: 1, users: [next] });
  expect((await s.directoryUsers.get(row.id))!.deletedAt).toBe(5);
  expect(await s.directoryUsers.remove(row.id)).toBe(true);
  expect(await s.directoryUsers.get(row.id)).toBeNull();
  await s.close();
});

it("adds the table to a version 3 file, keeping its rows", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dm-meta-directory-"));
  try {
    const file = path.join(dir, "meta.db");
    const old = await openSqliteMetaStore(file);
    const member = await old.members.create({ email: "o@example.com", displayName: "O", role: "owner" });
    await old.close();
    const db = new DatabaseSync(file);
    db.exec("DROP TABLE password_reset; DROP TABLE directory_user; PRAGMA user_version = 3");
    db.close();
    const s = await openSqliteMetaStore(file);
    expect(await s.members.list()).toEqual([member]);
    await s.directoryUsers.create({ ...ada, memberId: member.id });
    expect((await s.directoryUsers.getByMember(member.id))!.userName).toBe("ada");
    await s.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
