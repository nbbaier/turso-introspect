import { describe, expect, test } from "bun:test";

import { createClient } from "@libsql/client";

import { diffSchemas, renderMigration } from "./migration.js";
import { introspectSchema } from "./schema.js";

const schemaFromDdl = async (name: string, statements: string[]) => {
  const client = createClient({ url: ":memory:" });
  try {
    await client.batch(statements, "write");
    return await introspectSchema(client, name);
  } finally {
    client.close();
  }
};

describe("diffSchemas", () => {
  test("emits create table, create index, add column, and commented drop table", async () => {
    const from = await schemaFromDdl("from", [
      "CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT)",
      "CREATE TABLE stale (id INTEGER PRIMARY KEY)",
    ]);
    const to = await schemaFromDdl("to", [
      "CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, name TEXT)",
      "CREATE TABLE posts (id INTEGER PRIMARY KEY, user_id INTEGER)",
      "CREATE INDEX idx_posts_user ON posts (user_id)",
    ]);

    const result = diffSchemas(from, to);
    const sql = renderMigration(result);

    expect(sql).toContain("CREATE TABLE posts");
    expect(sql).toContain("CREATE INDEX idx_posts_user");
    expect(sql).toContain('ALTER TABLE "users" ADD COLUMN "name" TEXT;');
    expect(sql).toContain('-- DROP TABLE "stale";');
    expect(sql).not.toContain("DROP INDEX");
    expect(result.complete).toBe(false);
  });

  test("marks incompatible column changes as manual", async () => {
    const from = await schemaFromDdl("from", [
      "CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT)",
    ]);
    const to = await schemaFromDdl("to", [
      "CREATE TABLE users (id INTEGER PRIMARY KEY, email BLOB)",
    ]);

    const sql = renderMigration(diffSchemas(from, to));
    expect(sql).toContain(
      "-- MANUAL MIGRATION REQUIRED: users.email changed (TEXT -> BLOB); table rebuild needed"
    );
  });

  test("returns no steps for identical schemas", async () => {
    const from = await schemaFromDdl("from", [
      "CREATE TABLE users (id INTEGER PRIMARY KEY)",
    ]);
    const to = await schemaFromDdl("to", [
      "CREATE TABLE users (id INTEGER PRIMARY KEY)",
    ]);

    expect(diffSchemas(from, to).steps).toEqual([]);
  });

  test("marks unique-constraint changes as manual even when a column is added", async () => {
    const from = await schemaFromDdl("from", ["CREATE TABLE t(id INTEGER)"]);
    const to = await schemaFromDdl("to", [
      "CREATE TABLE t(id INTEGER UNIQUE, n INTEGER)",
    ]);

    const result = diffSchemas(from, to);
    const sql = renderMigration(result);

    expect(sql).toContain('ALTER TABLE "t" ADD COLUMN "n" INTEGER;');
    expect(sql).toContain(
      "-- MANUAL MIGRATION REQUIRED: t table definition changed beyond columns and foreign keys"
    );
    expect(result.complete).toBe(false);
  });

  test("recreates unchanged triggers after replacing a view", async () => {
    const from = await schemaFromDdl("from", [
      "CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT)",
      "CREATE VIEW vw AS SELECT id, v FROM t",
      "CREATE TRIGGER vw_ins INSTEAD OF INSERT ON vw BEGIN INSERT INTO t(id,v) VALUES (NEW.id, NEW.v); END",
    ]);
    const to = await schemaFromDdl("to", [
      "CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT)",
      "CREATE VIEW vw AS SELECT id, v FROM t WHERE v IS NOT NULL",
      "CREATE TRIGGER vw_ins INSTEAD OF INSERT ON vw BEGIN INSERT INTO t(id,v) VALUES (NEW.id, NEW.v); END",
    ]);

    const sql = renderMigration(diffSchemas(from, to));
    expect(sql).toContain('DROP VIEW "vw";');
    expect(sql).toContain(
      "CREATE VIEW vw AS SELECT id, v FROM t WHERE v IS NOT NULL;"
    );
    expect(sql).toContain(
      "CREATE TRIGGER vw_ins INSTEAD OF INSERT ON vw BEGIN INSERT INTO t(id,v) VALUES (NEW.id, NEW.v); END;"
    );
  });

  test("treats whitespace inside SQL literals as a real change", async () => {
    const from = await schemaFromDdl("from", [
      "CREATE VIEW vw AS SELECT 'a  b' AS value",
    ]);
    const to = await schemaFromDdl("to", [
      "CREATE VIEW vw AS SELECT 'a b' AS value",
    ]);

    const sql = renderMigration(diffSchemas(from, to));
    expect(sql).toContain('DROP VIEW "vw";');
    expect(sql).toContain("CREATE VIEW vw AS SELECT 'a b' AS value;");
  });

  test("marks non-constant added-column defaults as manual", async () => {
    const from = await schemaFromDdl("from", ["CREATE TABLE t(id INTEGER)"]);
    const to = await schemaFromDdl("to", [
      "CREATE TABLE t(id INTEGER, n INTEGER DEFAULT (1+2))",
    ]);

    const result = diffSchemas(from, to);
    const sql = renderMigration(result);
    expect(sql).toContain(
      "-- MANUAL MIGRATION REQUIRED: t.n cannot be added with ALTER TABLE ADD COLUMN"
    );
    expect(sql).not.toContain('ALTER TABLE "t" ADD COLUMN');
    expect(result.complete).toBe(false);
  });

  test("drops indexes before recreating a reused index name", async () => {
    const from = await schemaFromDdl("from", [
      "CREATE TABLE a(id INTEGER)",
      "CREATE TABLE b(id INTEGER)",
      "CREATE INDEX ix ON b(id)",
    ]);
    const to = await schemaFromDdl("to", [
      "CREATE TABLE a(id INTEGER)",
      "CREATE TABLE b(id INTEGER)",
      "CREATE INDEX ix ON a(id)",
    ]);

    const result = diffSchemas(from, to);
    const sql = renderMigration(result);
    expect(sql.indexOf('DROP INDEX "ix";')).toBeGreaterThanOrEqual(0);
    expect(sql.indexOf('DROP INDEX "ix";')).toBeLessThan(
      sql.indexOf("CREATE INDEX ix ON a(id);")
    );
    expect(result.complete).toBe(true);

    const client = createClient({ url: ":memory:" });
    try {
      await client.batch(
        [
          "CREATE TABLE a(id INTEGER)",
          "CREATE TABLE b(id INTEGER)",
          "CREATE INDEX ix ON b(id)",
        ],
        "write"
      );
      await client.executeMultiple(sql);
    } finally {
      client.close();
    }
  });

  test("detects composite foreign-key changes when a column is added", async () => {
    const from = await schemaFromDdl("from", [
      "CREATE TABLE p(x INTEGER, y INTEGER, PRIMARY KEY(x,y))",
      "CREATE TABLE t(a INTEGER, b INTEGER, FOREIGN KEY(a) REFERENCES p(x), FOREIGN KEY(b) REFERENCES p(y))",
    ]);
    const to = await schemaFromDdl("to", [
      "CREATE TABLE p(x INTEGER, y INTEGER, PRIMARY KEY(x,y))",
      "CREATE TABLE t(a INTEGER, b INTEGER, n INTEGER, FOREIGN KEY(a,b) REFERENCES p(x,y))",
    ]);

    const result = diffSchemas(from, to);
    expect(renderMigration(result)).toContain(
      "-- MANUAL MIGRATION REQUIRED: t foreign keys changed; table rebuild needed"
    );
    expect(result.complete).toBe(false);
  });

  test("marks added virtual tables as manual and skips shadow tables", async () => {
    const from = await schemaFromDdl("from", ["CREATE TABLE t(id INTEGER)"]);
    const to = await schemaFromDdl("to", [
      "CREATE TABLE t(id INTEGER)",
      "CREATE VIRTUAL TABLE docs USING fts5(body)",
    ]);

    const result = diffSchemas(from, to);
    const sql = renderMigration(result);
    expect(sql).toContain(
      "-- MANUAL MIGRATION REQUIRED: virtual table docs must be created manually"
    );
    expect(sql).not.toContain("CREATE TABLE 'docs_content'");
    expect(result.complete).toBe(false);
  });

  test("detects collate and autoincrement changes beside added columns", async () => {
    const collateFrom = await schemaFromDdl("from", [
      "CREATE TABLE t(id INTEGER PRIMARY KEY, name TEXT)",
    ]);
    const collateTo = await schemaFromDdl("to", [
      "CREATE TABLE t(id INTEGER PRIMARY KEY, name TEXT COLLATE NOCASE, n TEXT)",
    ]);
    expect(diffSchemas(collateFrom, collateTo).complete).toBe(false);

    const autoFrom = await schemaFromDdl("from", [
      "CREATE TABLE t(id INTEGER PRIMARY KEY)",
    ]);
    const autoTo = await schemaFromDdl("to", [
      "CREATE TABLE t(id INTEGER PRIMARY KEY AUTOINCREMENT, n INTEGER)",
    ]);
    expect(diffSchemas(autoFrom, autoTo).complete).toBe(false);
  });

  test("requires existing columns to stay an ordered prefix", async () => {
    const from = await schemaFromDdl("from", [
      "CREATE TABLE t(a TEXT, b TEXT)",
    ]);
    const to = await schemaFromDdl("to", [
      "CREATE TABLE t(a TEXT, n TEXT, b TEXT)",
    ]);

    const result = diffSchemas(from, to);
    expect(renderMigration(result)).toContain(
      "-- MANUAL MIGRATION REQUIRED: t column order changed; table rebuild needed"
    );
    expect(result.complete).toBe(false);
  });

  test("comments every line of destructive statements", async () => {
    const from = await schemaFromDdl("from", [
      'CREATE TABLE "old\nDROP TABLE keep; --" (id INTEGER)',
      "CREATE TABLE keep(id INTEGER)",
    ]);
    const to = await schemaFromDdl("to", ["CREATE TABLE keep(id INTEGER)"]);

    const sql = renderMigration(diffSchemas(from, to));
    expect(sql).toContain('-- DROP TABLE "old');
    expect(sql).toContain('-- DROP TABLE keep; --";');
    expect(sql).not.toMatch(/^DROP TABLE keep;/mu);
  });

  test("adds a column that is covered by an explicit unique index", async () => {
    const from = await schemaFromDdl("from", ["CREATE TABLE t(id INTEGER)"]);
    const to = await schemaFromDdl("to", [
      "CREATE TABLE t(id INTEGER, email TEXT)",
      "CREATE UNIQUE INDEX ix ON t(email)",
    ]);

    const result = diffSchemas(from, to);
    const sql = renderMigration(result);
    expect(sql).toContain('ALTER TABLE "t" ADD COLUMN "email" TEXT;');
    expect(sql).toContain("CREATE UNIQUE INDEX ix ON t(email);");
    expect(result.complete).toBe(true);
  });

  test("does not hang on CHECK tokens inside comments", async () => {
    const from = await schemaFromDdl("from", [
      "CREATE TABLE t(id INTEGER /* CHECK(( */)",
    ]);
    const to = await schemaFromDdl("to", [
      "CREATE TABLE t(id INTEGER /* CHECK(( */, n INTEGER)",
    ]);

    expect(diffSchemas(from, to).steps.length).toBeGreaterThan(0);
  });

  test("does not treat STRICT in a default or column name as a table option", async () => {
    const from = await schemaFromDdl("from", ["CREATE TABLE t(id INTEGER)"]);
    const defaultTo = await schemaFromDdl("to", [
      "CREATE TABLE t(id INTEGER, status TEXT DEFAULT 'STRICT')",
    ]);
    const nameTo = await schemaFromDdl("to", [
      "CREATE TABLE t(id INTEGER, strict TEXT)",
    ]);

    expect(diffSchemas(from, defaultTo).complete).toBe(true);
    expect(diffSchemas(from, nameTo).complete).toBe(true);
  });

  test("does not hide ordinary tables that share a virtual-table prefix", async () => {
    const from = await schemaFromDdl("from", [
      "CREATE VIRTUAL TABLE docs USING fts5(body)",
    ]);
    const to = await schemaFromDdl("to", [
      "CREATE VIRTUAL TABLE docs USING fts5(body)",
      "CREATE TABLE docs_metadata(id INTEGER)",
    ]);

    const sql = renderMigration(diffSchemas(from, to));
    expect(sql).toContain("CREATE TABLE docs_metadata");
  });

  test("adds a generated column together with an ordinary column", async () => {
    const from = await schemaFromDdl("from", ["CREATE TABLE t(a INTEGER)"]);
    const to = await schemaFromDdl("to", [
      "CREATE TABLE t(a INTEGER, n INTEGER, g INTEGER GENERATED ALWAYS AS (a+1) STORED)",
    ]);

    const sql = renderMigration(diffSchemas(from, to));
    expect(sql).toContain('ALTER TABLE "t" ADD COLUMN "n" INTEGER;');
    expect(sql).toContain(
      "-- MANUAL MIGRATION REQUIRED: t.g cannot be added with ALTER TABLE ADD COLUMN"
    );
    expect(sql).not.toContain(
      'ALTER TABLE "t" ADD COLUMN "g" INTEGER GENERATED ALWAYS AS (a+1) STORED;'
    );
  });

  test("preserves COLLATE on quoted column names", async () => {
    const from = await schemaFromDdl("from", ["CREATE TABLE t(id INTEGER)"]);
    const to = await schemaFromDdl("to", [
      "CREATE TABLE t(id INTEGER, 'odd name' TEXT COLLATE NOCASE)",
    ]);

    expect(renderMigration(diffSchemas(from, to))).toContain(
      'ALTER TABLE "t" ADD COLUMN "odd name" TEXT COLLATE NOCASE;'
    );
  });

  test("releases reused index names from commented table drops", async () => {
    const from = await schemaFromDdl("from", [
      "CREATE TABLE stale(id INTEGER)",
      "CREATE INDEX ix ON stale(id)",
      "CREATE TABLE keep(id INTEGER)",
    ]);
    const to = await schemaFromDdl("to", [
      "CREATE TABLE keep(id INTEGER)",
      "CREATE INDEX ix ON keep(id)",
    ]);

    const result = diffSchemas(from, to);
    const sql = renderMigration(result);
    expect(sql.indexOf('DROP INDEX "ix";')).toBeGreaterThanOrEqual(0);
    expect(sql.indexOf('DROP INDEX "ix";')).toBeLessThan(
      sql.indexOf("CREATE INDEX ix ON keep(id);")
    );

    const client = createClient({ url: ":memory:" });
    try {
      await client.batch(
        [
          "CREATE TABLE stale(id INTEGER)",
          "CREATE INDEX ix ON stale(id)",
          "CREATE TABLE keep(id INTEGER)",
        ],
        "write"
      );
      await client.executeMultiple(
        sql
          .split("\n")
          .filter((line) => !line.startsWith("--"))
          .join("\n")
      );
    } finally {
      client.close();
    }
  });

  test("does not create an index for a column left as manual", async () => {
    const from = await schemaFromDdl("from", ["CREATE TABLE t(id INTEGER)"]);
    const to = await schemaFromDdl("to", [
      "CREATE TABLE t(id INTEGER, code TEXT NOT NULL)",
      "CREATE INDEX ix ON t(code)",
    ]);

    const sql = renderMigration(diffSchemas(from, to));
    expect(sql).toContain(
      "-- MANUAL MIGRATION REQUIRED: t.code cannot be added with ALTER TABLE ADD COLUMN"
    );
    expect(sql).not.toContain("CREATE INDEX ix ON t(code);");
  });

  test("allows boolean constant defaults on added columns", async () => {
    const from = await schemaFromDdl("from", ["CREATE TABLE t(id INTEGER)"]);
    const to = await schemaFromDdl("to", [
      "CREATE TABLE t(id INTEGER, enabled BOOLEAN NOT NULL DEFAULT TRUE)",
    ]);

    const result = diffSchemas(from, to);
    expect(renderMigration(result)).toContain(
      'ALTER TABLE "t" ADD COLUMN "enabled" BOOLEAN NOT NULL DEFAULT TRUE;'
    );
    expect(result.complete).toBe(true);
  });

  test("treats quoted and unquoted added columns as the same definition", async () => {
    const from = await schemaFromDdl("from", ["CREATE TABLE t(id INTEGER)"]);
    const to = await schemaFromDdl("to", [
      "CREATE TABLE t(id INTEGER, name TEXT)",
    ]);
    const sql = renderMigration(diffSchemas(from, to));
    const client = createClient({ url: ":memory:" });
    try {
      await client.execute("CREATE TABLE t(id INTEGER)");
      await client.executeMultiple(sql);
      const after = await introspectSchema(client, "after");
      expect(diffSchemas(after, to).steps).toEqual([]);
    } finally {
      client.close();
    }
  });

  test("allows inline REFERENCES and CHECK on added columns", async () => {
    const from = await schemaFromDdl("from", [
      "CREATE TABLE p(id INTEGER PRIMARY KEY)",
      "CREATE TABLE t(id INTEGER)",
    ]);
    const to = await schemaFromDdl("to", [
      "CREATE TABLE p(id INTEGER PRIMARY KEY)",
      "CREATE TABLE t(id INTEGER, p_id INTEGER REFERENCES p(id), n INTEGER CHECK(n >= 0))",
    ]);

    const result = diffSchemas(from, to);
    const sql = renderMigration(result);
    expect(sql).toContain(
      'ALTER TABLE "t" ADD COLUMN "p_id" INTEGER REFERENCES p(id);'
    );
    expect(sql).toContain(
      "-- MANUAL MIGRATION REQUIRED: t.n cannot be added with ALTER TABLE ADD COLUMN"
    );
    expect(result.complete).toBe(false);
  });

  test("marks REFERENCES columns with non-null defaults as manual", async () => {
    const from = await schemaFromDdl("from", [
      "CREATE TABLE p(id INTEGER PRIMARY KEY)",
      "CREATE TABLE t(id INTEGER)",
    ]);
    const to = await schemaFromDdl("to", [
      "CREATE TABLE p(id INTEGER PRIMARY KEY)",
      "CREATE TABLE t(id INTEGER, p_id INTEGER REFERENCES p(id) DEFAULT 1)",
    ]);

    expect(diffSchemas(from, to).complete).toBe(false);
    expect(renderMigration(diffSchemas(from, to))).not.toContain(
      'ALTER TABLE "t" ADD COLUMN "p_id"'
    );
  });

  test("detects a removed generated column", async () => {
    const from = await schemaFromDdl("from", [
      "CREATE TABLE t(x INTEGER, g INTEGER GENERATED ALWAYS AS (x*2) VIRTUAL)",
    ]);
    const to = await schemaFromDdl("to", ["CREATE TABLE t(x INTEGER)"]);

    const result = diffSchemas(from, to);
    expect(result.steps.length).toBeGreaterThan(0);
    expect(result.complete).toBe(false);
  });

  test("does not add a column that already exists as generated", async () => {
    const from = await schemaFromDdl("from", [
      "CREATE TABLE t(x INTEGER, g INTEGER GENERATED ALWAYS AS (x*2) VIRTUAL)",
    ]);
    const to = await schemaFromDdl("to", [
      "CREATE TABLE t(x INTEGER, g INTEGER)",
    ]);

    const sql = renderMigration(diffSchemas(from, to));
    expect(sql).not.toContain('ADD COLUMN "g"');
    expect(sql).toContain("MANUAL MIGRATION REQUIRED");
  });

  test("does not treat ordinary suffix tables as virtual-table shadows", async () => {
    const schema = await schemaFromDdl("same", [
      "CREATE TABLE user_data(id INTEGER)",
      "CREATE TABLE app_config(k TEXT)",
    ]);

    expect(diffSchemas(schema, schema).steps).toEqual([]);
  });

  test("does not drop an unrelated index whose name is a prefix", async () => {
    const from = await schemaFromDdl("from", [
      "CREATE TABLE old(id INTEGER)",
      "CREATE INDEX idx ON old(id)",
      "CREATE TABLE keep(id INTEGER, email TEXT)",
    ]);
    const to = await schemaFromDdl("to", [
      "CREATE TABLE keep(id INTEGER, email TEXT)",
      "CREATE INDEX idx_keep_email ON keep(email)",
    ]);

    const sql = renderMigration(diffSchemas(from, to));
    expect(sql).not.toContain('DROP INDEX "idx";');
    expect(sql).toContain("CREATE INDEX idx_keep_email ON keep(email);");
  });

  test("marks CHECK columns as manual because existing rows may fail the check", async () => {
    const from = await schemaFromDdl("from", ["CREATE TABLE a(id INTEGER)"]);
    const to = await schemaFromDdl("to", [
      "CREATE TABLE a(id INTEGER, c INTEGER DEFAULT 0 CHECK (c > 0))",
    ]);

    const result = diffSchemas(from, to);
    expect(renderMigration(result)).toContain(
      "-- MANUAL MIGRATION REQUIRED: a.c cannot be added with ALTER TABLE ADD COLUMN"
    );
    expect(result.complete).toBe(false);
  });

  test("does not crash when a manual column name has regex characters", async () => {
    const from = await schemaFromDdl("from", ["CREATE TABLE t(id INTEGER)"]);
    const to = await schemaFromDdl("to", [
      'CREATE TABLE t(id INTEGER, "c(" TEXT NOT NULL)',
      'CREATE INDEX ix ON t("c(")',
    ]);

    const sql = renderMigration(diffSchemas(from, to));
    expect(sql).toContain("MANUAL MIGRATION REQUIRED");
    expect(sql).not.toContain('CREATE INDEX ix ON t("c(")');
  });

  test("ignores formatting-only table SQL differences", async () => {
    const from = await schemaFromDdl("from", [
      "CREATE TABLE t(a INTEGER, name TEXT)",
    ]);
    const to = await schemaFromDdl("to", [
      "CREATE TABLE t(\n  a INTEGER,\n  name TEXT\n)",
    ]);

    expect(diffSchemas(from, to).steps).toEqual([]);
  });
});
