import { Command } from "commander";

import pkg from "../package.json";
import { diff } from "./commands/diff.js";
import { introspect } from "./commands/introspect.js";
import { handleError } from "./lib/errors.js";

const program = new Command();

const parseNonNegativeIntOption = (value: string): number => {
  const trimmed = value.trim();
  if (!/^\d+$/u.test(trimmed)) {
    return Number.NaN;
  }
  return Number(trimmed);
};

program
  .name("turso-introspect")
  .description("Introspect the database schema of a Turso/libsql database")
  .version(pkg.version)
  .enablePositionalOptions()
  .argument(
    "[database]",
    "Database URL (libsql://...), name, or local SQLite file path"
  )
  .option("--org <name>", "Organization name (required when using db name)")
  .option(
    "--token <token>",
    "Authentication token (overrides TURSO_AUTH_TOKEN)"
  )
  .option(
    "-o, --output <path>",
    'Output file path, or "-" for stdout (default: {db}-schema.{sql|json|ts})'
  )
  .option("--stdout", "Write to stdout instead of file")
  .option(
    "--format <type>",
    "Output format: sql (default), json, or typescript",
    "sql"
  )
  .option("--tables <list>", "Comma-separated list of tables to include")
  .option(
    "--exclude-tables <list>",
    "Comma-separated list of tables to exclude"
  )
  .option("--include-system", "Include SQLite/libsql system tables")
  .option("--normalize-defaults", "Normalize common DEFAULT expressions")
  .option("--check", "Validate connection without producing output")
  .option(
    "--retries <number>",
    "Retry failed connections N times",
    parseNonNegativeIntOption,
    3
  )
  .option(
    "--retry-delay <ms>",
    "Base retry delay in milliseconds",
    parseNonNegativeIntOption,
    500
  )
  .option("-q, --quiet", "Suppress warnings and informational output")
  .option("-v, --verbose", "Show detailed progress information")
  .action(async (database, options) => {
    try {
      await introspect(database, options);
    } catch (error: unknown) {
      handleError(error);
    }
  });

program
  .command("diff")
  .description("Compare schemas between two sources")
  .argument("<db1>", "First database source")
  .argument("<db2>", "Second database source")
  .option(
    "--diff-format <type>",
    "Output format: diff (default) or migration SQL",
    "diff"
  )
  .option("--org <name>", "Organization (when using db names)")
  .option("--token <token>", "Authentication token")
  .option(
    "--retries <number>",
    "Retry failed connections N times",
    parseNonNegativeIntOption,
    3
  )
  .option(
    "--retry-delay <ms>",
    "Base retry delay in milliseconds",
    parseNonNegativeIntOption,
    500
  )
  .option("-q, --quiet", "Suppress warnings and informational output")
  .option("-v, --verbose", "Show detailed progress information")
  .action(async (db1, db2, options) => {
    try {
      await diff(db1, db2, options);
    } catch (error: unknown) {
      handleError(error);
    }
  });

program.parse();
