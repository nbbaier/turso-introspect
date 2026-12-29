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
});
