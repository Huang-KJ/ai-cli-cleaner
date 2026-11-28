import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import {
  columnNames, protectSqliteRewrite, protectSqliteUpdates, tableExists, tableNames, withSqliteTransaction
} from "../src/conversations/sqlite.js";

describe("shared SQLite mechanisms", () => {
  it("commits synchronous results and rolls back changes when the operation fails", () => {
    const database = new DatabaseSync(":memory:");
    try {
      database.exec("CREATE TABLE items (value TEXT)");
      expect(withSqliteTransaction(database, () => {
        database.exec("INSERT INTO items VALUES ('committed')");
        return "result";
      })).toBe("result");
      const failure = new Error("operation failed");
      expect(() => withSqliteTransaction(database, () => {
        database.exec("INSERT INTO items VALUES ('rolled-back')");
        throw failure;
      })).toThrow(failure);
      expect(database.prepare("SELECT * FROM items").all()).toEqual([{ value: "committed" }]);
      expect(database.isTransaction).toBe(false);
    } finally { database.close(); }
  });

  it("preserves a trigger error when SQLite automatically rolls back the transaction", () => {
    const database = new DatabaseSync(":memory:");
    try {
      database.exec(`CREATE TABLE items (value TEXT); INSERT INTO items VALUES ('keep');
        CREATE TRIGGER stop_delete BEFORE DELETE ON items BEGIN SELECT RAISE(ROLLBACK, 'trigger stopped deletion'); END;`);
      expect(() => withSqliteTransaction(database, () => database.exec("DELETE FROM items")))
        .toThrow("trigger stopped deletion");
      expect(database.prepare("SELECT * FROM items").all()).toEqual([{ value: "keep" }]);
      expect(database.isTransaction).toBe(false);
    } finally { database.close(); }
  });

  it("preserves both the operation error and a failed rollback", () => {
    const database = new DatabaseSync(":memory:");
    const exec = database.exec.bind(database);
    const failure = new Error("operation failed");
    const rollback = new Error("rollback failed");
    const spy = vi.spyOn(database, "exec").mockImplementation((sql) => {
      if (sql === "ROLLBACK") throw rollback;
      exec(sql);
    });
    try {
      let received: unknown;
      try {
        withSqliteTransaction(database, () => { throw failure; });
      } catch (error) { received = error; }
      expect(received).toBeInstanceOf(AggregateError);
      expect(received).toMatchObject({ message: failure.message, cause: failure, errors: [failure, rollback] });
    } finally { spy.mockRestore(); database.close(); }
  });

  it("preserves table enumeration order and handles quoted identifiers", () => {
    const database = new DatabaseSync(":memory:");
    try {
      database.exec('CREATE TABLE z (id TEXT); CREATE TABLE a (id TEXT); CREATE TABLE "table""name" ("column""name" TEXT);');
      expect(tableNames(database)).toEqual(["z", "a", 'table"name']);
      expect(tableExists(database, 'table"name')).toBe(true);
      expect(tableExists(database, "missing")).toBe(false);
      expect(columnNames(database, 'table"name')).toEqual(new Set(['column"name']));
    } finally { database.close(); }
  });

  it("allows selected rows to change in place but rejects added, removed, or unselected changes", () => {
    const database = new DatabaseSync(":memory:");
    try {
      database.exec("CREATE TABLE settings (key TEXT, value TEXT); INSERT INTO settings VALUES ('target', 'old'), ('other', 'keep')");
      const selected = (table: string, row: Record<string, unknown>) => table === "settings" && row.key === "target";
      const check = (change: string): void => {
        const assertRetained = protectSqliteUpdates(database, selected);
        database.exec("SAVEPOINT probe");
        try {
          database.exec(change);
          assertRetained();
        } finally { database.exec("ROLLBACK TO probe; RELEASE probe"); }
      };
      expect(() => check("UPDATE settings SET value = 'new' WHERE key = 'target'")).not.toThrow();
      expect(() => check("INSERT INTO settings VALUES ('target', 'duplicate')")).toThrow(/Row count in settings changed/);
      expect(() => check("DELETE FROM settings WHERE key = 'target'")).toThrow(/Row count in settings changed/);
      expect(() => check("UPDATE settings SET value = 'changed' WHERE key = 'other'")).toThrow(/Unselected data in settings changed/);
      expect(() => check("UPDATE settings SET key = 'moved' WHERE key = 'target'")).toThrow(/Unselected data in settings changed/);
      expect(() => check("UPDATE settings SET key = 'other' WHERE key = 'target'")).toThrow(/settings changed; update canceled/);
      expect(() => check("CREATE TABLE extra (value TEXT)")).toThrow(/Database tables changed/);
    } finally { database.close(); }
  });

  it("protects combined rewrites: updated rows keep the expected value and deleted rows disappear", () => {
    const database = new DatabaseSync(":memory:");
    try {
      database.exec(`CREATE TABLE settings (key TEXT, value TEXT);
        INSERT INTO settings VALUES ('update', 'old'), ('delete', 'gone'), ('other', 'keep')`);
      const target = (table: string, row: Record<string, unknown>) =>
        table !== "settings" ? undefined : row.key === "update" ? "update" as const : row.key === "delete" ? "delete" as const : undefined;
      const check = (change: string): void => {
        const assertRetained = protectSqliteRewrite(database, target, (_table, row) => row.value === "new");
        database.exec("SAVEPOINT probe");
        try {
          database.exec(change);
          assertRetained();
        } finally { database.exec("ROLLBACK TO probe; RELEASE probe"); }
      };
      const rewrite = "UPDATE settings SET value = 'new' WHERE key = 'update'; DELETE FROM settings WHERE key = 'delete';";
      expect(() => check(rewrite)).not.toThrow();
      expect(() => check("DELETE FROM settings WHERE key IN ('update', 'delete')")).toThrow(/Row count in settings changed/);
      expect(() => check("UPDATE settings SET value = 'new' WHERE key = 'update'")).toThrow(/Deleted data remains in settings/);
      expect(() => check("UPDATE settings SET value = 'wrong' WHERE key = 'update'; DELETE FROM settings WHERE key = 'delete';"))
        .toThrow(/Rewritten data in settings does not match/);
      expect(() => check(`${rewrite} UPDATE settings SET value = 'changed' WHERE key = 'other';`))
        .toThrow(/Unselected data in settings changed/);
      expect(() => check(`${rewrite} INSERT INTO settings VALUES ('extra', 'row');`)).toThrow(/Unselected data in settings changed/);
      expect(() => check(`${rewrite} INSERT INTO settings VALUES ('update', 'new');`)).toThrow(/Row count in settings changed/);
      expect(() => check(`${rewrite} CREATE TABLE extra (value TEXT);`)).toThrow(/Database tables changed/);
    } finally { database.close(); }
  });
});
