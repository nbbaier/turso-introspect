import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { platform } from "node:os";
import path from "node:path";

import type { Client } from "@libsql/client";

import { createDbClient } from "../src/lib/db.js";
import { introspectSchema } from "../src/lib/schema.js";
import type { Schema } from "../src/lib/schema.js";

interface SmokeEnv {
  url: string;
  token: string;
  platformToken?: string;
  org?: string;
  database?: string;
}

interface Fixture {
  prefix: string;
  users: string;
  posts: string;
  index: string;
  view: string;
  trigger: string;
}

const secrets: string[] = [];

const redact = (value: string): string => {
  let redacted = value;
  for (const secret of secrets) {
    if (secret.length > 0) {
      redacted = redacted.replaceAll(secret, "[redacted]");
    }
  }
  return redacted;
};

const fail = (message: string): never => {
  throw new Error(redact(message));
};

const readEnv = (): SmokeEnv | null => {
  const url = process.env.TURSO_TEST_URL?.trim() ?? "";
  const token = process.env.TURSO_TEST_TOKEN?.trim() ?? "";
  if (url.length === 0 || token.length === 0) {
    return null;
  }
  secrets.push(token);
  const platformToken = process.env.TURSO_TEST_PLATFORM_TOKEN?.trim();
  const org = process.env.TURSO_TEST_ORG?.trim();
  const database = process.env.TURSO_TEST_DB?.trim();
  if (platformToken) {
    secrets.push(platformToken);
  }
  return { url, token, platformToken, org, database };
};

const hasPlatformConfig = (
  env: SmokeEnv
): env is SmokeEnv & {
  platformToken: string;
  org: string;
  database: string;
} =>
  Boolean(env.platformToken && env.org && env.database) &&
  !env.url.startsWith("file:");

const makeFixture = (): Fixture => {
  const prefix = `smoke_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  return {
    prefix,
    users: `${prefix}_users`,
    posts: `${prefix}_posts`,
    index: `${prefix}_posts_user`,
    view: `${prefix}_post_titles`,
    trigger: `${prefix}_posts_touch`,
  };
};

const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;

const seed = async (client: Client, fixture: Fixture): Promise<void> => {
  await client.executeMultiple(`
    CREATE TABLE ${quote(fixture.users)} (
      id INTEGER PRIMARY KEY,
      email TEXT NOT NULL
    );
    CREATE TABLE ${quote(fixture.posts)} (
      id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES ${quote(fixture.users)}(id),
      title TEXT
    );
    CREATE INDEX ${quote(fixture.index)} ON ${quote(fixture.posts)} (user_id);
    CREATE VIEW ${quote(fixture.view)} AS SELECT title FROM ${quote(fixture.posts)};
    CREATE TRIGGER ${quote(fixture.trigger)}
      AFTER INSERT ON ${quote(fixture.posts)}
      BEGIN
        UPDATE ${quote(fixture.posts)} SET title = title WHERE id = NEW.id;
      END;
  `);
};

const cleanup = async (client: Client, fixture: Fixture): Promise<void> => {
  await client.executeMultiple(`
    DROP TRIGGER IF EXISTS ${quote(fixture.trigger)};
    DROP VIEW IF EXISTS ${quote(fixture.view)};
    DROP INDEX IF EXISTS ${quote(fixture.index)};
    DROP TABLE IF EXISTS ${quote(fixture.posts)};
    DROP TABLE IF EXISTS ${quote(fixture.users)};
  `);
};

const schemaSnapshot = (schema: Schema, fixture: Fixture) => {
  const tables = schema.tables
    .filter((table) => table.name.startsWith(fixture.prefix))
    .map((table) => ({
      name: table.name,
      columns: table.columns.map((column) => column.name),
      foreignKeys: table.foreignKeys.map((fk) => ({
        table: fk.table,
        from: fk.from,
        to: fk.to,
      })),
      indexes: table.indexes
        .filter((index) => index.origin === "c")
        .map((index) => index.name)
        .toSorted(),
    }));
  return {
    tables,
    views: schema.views
      .filter((view) => view.name.startsWith(fixture.prefix))
      .map((view) => view.name)
      .toSorted(),
    triggers: schema.triggers
      .filter((trigger) => trigger.name.startsWith(fixture.prefix))
      .map((trigger) => trigger.name)
      .toSorted(),
  };
};

const assertFixture = (
  schema: Schema,
  fixture: Fixture,
  label: string
): void => {
  const snapshot = schemaSnapshot(schema, fixture);
  const users = snapshot.tables.find((table) => table.name === fixture.users);
  const posts = snapshot.tables.find((table) => table.name === fixture.posts);
  if (!users || !posts) {
    fail(`${label}: seeded tables were not introspected`);
    return;
  }
  if (
    posts.foreignKeys.length !== 1 ||
    posts.foreignKeys[0]?.table !== fixture.users
  ) {
    fail(`${label}: expected a foreign key from posts to users`);
  }
  if (!posts.indexes.includes(fixture.index)) {
    fail(`${label}: expected explicit index ${fixture.index}`);
  }
  if (!snapshot.views.includes(fixture.view)) {
    fail(`${label}: expected view ${fixture.view}`);
  }
  if (!snapshot.triggers.includes(fixture.trigger)) {
    fail(`${label}: expected trigger ${fixture.trigger}`);
  }
};

const snapshotsEqual = (left: unknown, right: unknown): boolean =>
  JSON.stringify(left) === JSON.stringify(right);

const statementSql = (statement: unknown): string => {
  if (typeof statement === "string") {
    return statement;
  }
  if (
    statement &&
    typeof statement === "object" &&
    "sql" in statement &&
    typeof statement.sql === "string"
  ) {
    return statement.sql;
  }
  return String(statement);
};

const forcePragmaFallback = (client: Client): Client =>
  new Proxy(client, {
    get(target, property, receiver) {
      if (property === "execute") {
        return (...args: unknown[]) => {
          const sql = statementSql(args[0]);
          if (
            /pragma_(?:table_info|foreign_key_list|index_list|index_info)/iu.test(
              sql
            )
          ) {
            return Promise.reject(
              new Error("no such table: pragma_table_info")
            );
          }
          return target.execute(...(args as Parameters<Client["execute"]>));
        };
      }
      const value = Reflect.get(target, property, receiver);
      if (typeof value === "function") {
        return value.bind(target);
      }
      return value;
    },
  });

const settingsPathForHome = (home: string): string => {
  if (platform() === "darwin") {
    return path.join(home, "Library/Application Support/turso/settings.json");
  }
  return path.join(home, ".config/turso/settings.json");
};

const runCliJson = async (
  url: string,
  token: string
): Promise<{ exitCode: number; stdout: string; stderr: string }> => {
  const proc = Bun.spawn(
    ["bun", "run", "src/index.ts", url, "--stdout", "--format", "json"],
    {
      cwd: path.resolve(import.meta.dir, ".."),
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        TURSO_AUTH_TOKEN: token,
      },
    }
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
};

const run = async (): Promise<void> => {
  const env = readEnv();
  if (!env) {
    console.log(
      "smoke skipped: set TURSO_TEST_URL and TURSO_TEST_TOKEN to run against a Turso database"
    );
    return;
  }

  const fixture = makeFixture();
  const admin = await createDbClient({
    database: env.url,
    token: env.token,
    org: env.org,
  });

  try {
    await seed(admin, fixture);

    const case1 = await introspectSchema(admin, env.url);
    assertFixture(case1, fixture, "case 1 database token");
    console.log("case 1 database token: pass");

    if (hasPlatformConfig(env)) {
      const exchanged = await createDbClient({
        database: env.database,
        org: env.org,
        token: env.platformToken,
      });
      try {
        const case2 = await introspectSchema(exchanged, env.database);
        assertFixture(case2, fixture, "case 2 platform-token exchange");
        if (
          !snapshotsEqual(
            schemaSnapshot(case1, fixture),
            schemaSnapshot(case2, fixture)
          )
        ) {
          fail("case 2: platform-token schema did not match case 1");
        }
        console.log("case 2 platform-token exchange: pass");
      } finally {
        exchanged.close();
      }

      const home = await fs.mkdtemp(path.join("/tmp", "turso-smoke-home-"));
      const previousHome = process.env.HOME;
      const previousToken = process.env.TURSO_AUTH_TOKEN;
      try {
        const settingsPath = settingsPathForHome(home);
        await fs.mkdir(path.dirname(settingsPath), { recursive: true });
        await fs.writeFile(
          settingsPath,
          `${JSON.stringify({ token: env.platformToken })}\n`
        );
        process.env.HOME = home;
        delete process.env.TURSO_AUTH_TOKEN;
        const fromSettings = await createDbClient({
          database: env.database,
          org: env.org,
        });
        try {
          const case3 = await introspectSchema(fromSettings, env.database);
          assertFixture(case3, fixture, "case 3 Turso CLI settings");
          console.log("case 3 Turso CLI settings: pass");
        } finally {
          fromSettings.close();
        }
      } finally {
        if (previousHome === undefined) {
          delete process.env.HOME;
        } else {
          process.env.HOME = previousHome;
        }
        if (previousToken === undefined) {
          delete process.env.TURSO_AUTH_TOKEN;
        } else {
          process.env.TURSO_AUTH_TOKEN = previousToken;
        }
        await fs.rm(home, { recursive: true, force: true });
      }
    } else {
      console.log(
        "case 2 platform-token exchange: skipped (need TURSO_TEST_PLATFORM_TOKEN, TURSO_TEST_ORG, TURSO_TEST_DB, and a remote URL)"
      );
      console.log(
        "case 3 Turso CLI settings: skipped (need TURSO_TEST_PLATFORM_TOKEN, TURSO_TEST_ORG, TURSO_TEST_DB, and a remote URL)"
      );
    }

    const fallbackClient = forcePragmaFallback(admin);
    const case4 = await introspectSchema(fallbackClient, env.url);
    assertFixture(case4, fixture, "case 4 pragma fallback");
    if (
      !snapshotsEqual(
        schemaSnapshot(case1, fixture),
        schemaSnapshot(case4, fixture)
      )
    ) {
      fail("case 4: fallback schema did not match batch schema");
    }
    console.log("case 4 pragma fallback: pass");

    const cli = await runCliJson(env.url, env.token);
    if (cli.exitCode !== 0) {
      fail(`case 5 CLI: exit ${cli.exitCode}: ${cli.stderr}`);
    }
    let parsed: Schema | undefined;
    try {
      parsed = JSON.parse(cli.stdout) as Schema;
    } catch {
      fail("case 5 CLI: stdout was not valid JSON");
    }
    if (!parsed) {
      fail("case 5 CLI: stdout was not valid JSON");
      return;
    }
    assertFixture(parsed, fixture, "case 5 CLI");
    console.log("case 5 CLI json: pass");
  } finally {
    try {
      await cleanup(admin, fixture);
    } finally {
      admin.close();
    }
  }
};

try {
  await run();
} catch (error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(redact(message));
  process.exitCode = 1;
}
