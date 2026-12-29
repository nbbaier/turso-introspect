import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createClient } from "@libsql/client";

let dir: string;
let dbPath: string;

const cliEntry = path.resolve("src/index.ts");

const runCliIn = async (cwd: string, ...args: string[]) => {
  const proc = Bun.spawn(["bun", "run", cliEntry, ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  return { stdout, stderr, exitCode };
};

const runCli = (...args: string[]) => runCliIn(process.cwd(), ...args);

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "turso-introspect-cli-"));
  dbPath = path.join(dir, "fixture.db");
  const client = createClient({ url: `file:${dbPath}` });
  await client.execute("CREATE TABLE t (id INTEGER PRIMARY KEY)");
  client.close();
});

afterAll(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe("CLI stdout/stderr stream separation", () => {
  test("--stdout -v keeps status logging off stdout", async () => {
    const { stdout, stderr, exitCode } = await runCli(dbPath, "--stdout", "-v");

    expect(exitCode).toBe(0);
    expect(stdout).toContain("CREATE TABLE t");
    expect(stdout).not.toContain("Found ");
    expect(stdout).not.toContain("Introspecting");
    expect(stderr).toContain("Found 1 tables");
  });

  test("--stdout -q suppresses stderr status output", async () => {
    const { stdout, stderr, exitCode } = await runCli(dbPath, "--stdout", "-q");

    expect(exitCode).toBe(0);
    expect(stderr.trim()).toBe("");
    expect(stdout).toContain("CREATE TABLE t");
  });
});
describe("-o - writes to stdout", () => {
  test("writes the schema to stdout and creates no '-' file", async () => {
    const workDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "turso-introspect-dash-")
    );
    try {
      const { stdout, exitCode } = await runCliIn(workDir, dbPath, "-o", "-");

      expect(exitCode).toBe(0);
      expect(stdout).toContain("CREATE TABLE t");
      expect(await fs.readdir(workDir)).not.toContain("-");
    } finally {
      await fs.rm(workDir, { recursive: true, force: true });
    }
  });

  test("-o - -v keeps status logging off stdout", async () => {
    const workDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "turso-introspect-dash-")
    );
    try {
      const { stdout, stderr, exitCode } = await runCliIn(
        workDir,
        dbPath,
        "-o",
        "-",
        "-v"
      );

      expect(exitCode).toBe(0);
      expect(stdout).toContain("CREATE TABLE t");
      expect(stdout).not.toContain("Introspecting");
      expect(stderr).toContain("Found 1 tables");
      expect(await fs.readdir(workDir)).not.toContain("-");
    } finally {
      await fs.rm(workDir, { recursive: true, force: true });
    }
  });
});

describe("CLI argument validation & exit codes (B6, B10, B11)", () => {
  test("rejects non-integer --retries and --retry-delay with exit code 2 (B10)", async () => {
    const results = await Promise.all(
      [
        [dbPath, "--retries", "2.5"],
        [dbPath, "--retries", "3abc"],
        [dbPath, "--retry-delay", "500ms"],
      ].map((badArgs) => runCli(...badArgs))
    );
    for (const { exitCode, stderr } of results) {
      expect(exitCode).toBe(2);
      expect(stderr).toContain("Invalid --");
    }
  });

  test("rejects empty --tables and --exclude-tables with exit code 2 (B11)", async () => {
    const tablesRes = await runCli(dbPath, "--tables", "");
    expect(tablesRes.exitCode).toBe(2);
    expect(tablesRes.stderr).toContain("Invalid --tables");

    const excludeRes = await runCli(dbPath, "--exclude-tables", "");
    expect(excludeRes.exitCode).toBe(2);
    expect(excludeRes.stderr).toContain("Invalid --exclude-tables");
  });

  test("exits with code 2 when --org is missing for a bare database name (B6)", async () => {
    const { exitCode, stderr } = await runCli("mydb");
    expect(exitCode).toBe(2);
    expect(stderr).toContain("--org");
  });
});

describe("diff subcommand option parsing (B13)", () => {
  test("options after diff's positionals bind to diff, not the root command", async () => {
    const schemaPath = path.join(dir, "other.sql");
    await fs.writeFile(schemaPath, "CREATE TABLE other (id INTEGER);");

    const verbose = await runCli("diff", dbPath, schemaPath, "-v");
    expect(verbose.stderr).toContain("Reading schema from file");

    const badRetries = await runCli(
      "diff",
      dbPath,
      schemaPath,
      "--retries",
      "2.5"
    );
    expect(badRetries.exitCode).toBe(2);
    expect(badRetries.stderr).toContain("Invalid --retries");
  });
});
