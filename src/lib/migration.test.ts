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
			"-- MANUAL MIGRATION REQUIRED: users.email changed (TEXT -> BLOB); table rebuild needed",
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
			"-- MANUAL MIGRATION REQUIRED: t table definition changed beyond columns and foreign keys",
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
			"CREATE VIEW vw AS SELECT id, v FROM t WHERE v IS NOT NULL;",
		);
		expect(sql).toContain(
			"CREATE TRIGGER vw_ins INSTEAD OF INSERT ON vw BEGIN INSERT INTO t(id,v) VALUES (NEW.id, NEW.v); END;",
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

	test("parenthesizes expression defaults when adding a column", async () => {
		const from = await schemaFromDdl("from", ["CREATE TABLE t(id INTEGER)"]);
		const to = await schemaFromDdl("to", [
			"CREATE TABLE t(id INTEGER, n INTEGER DEFAULT (1+2))",
		]);

		const result = diffSchemas(from, to);
		const sql = renderMigration(result);
		expect(sql).toContain(
			'ALTER TABLE "t" ADD COLUMN "n" INTEGER DEFAULT (1+2);',
		);
		expect(result.complete).toBe(true);

		const client = createClient({ url: ":memory:" });
		try {
			await client.execute("CREATE TABLE t(id INTEGER)");
			await client.executeMultiple(sql);
			const migrated = await introspectSchema(client, "migrated");
			expect(
				migrated.tables[0]?.columns.find((column) => column.name === "n")
					?.dflt_value,
			).toBe("1+2");
		} finally {
			client.close();
		}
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
			sql.indexOf("CREATE INDEX ix ON a(id);"),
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
				"write",
			);
			await client.executeMultiple(sql);
		} finally {
			client.close();
		}
	});
});
