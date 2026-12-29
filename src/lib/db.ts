import fs from "node:fs/promises";
import { homedir, platform } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { createClient as createLibsqlClient } from "@libsql/client";
import type { Client } from "@libsql/client";

import { CliError, invalidArgsError, notFoundError } from "./errors.js";
import { withRetry } from "./retry.js";
import type { RetryOptions } from "./retry.js";

export interface ConnectionConfig {
  database: string;
  org?: string;
  token?: string;
  retries?: number;
  retryDelayMs?: number;
}

export const resolveDatabaseUrl = (database: string, org?: string): string => {
  if (
    database.startsWith("file:") ||
    database.startsWith("libsql://") ||
    database.startsWith("http://") ||
    database.startsWith("https://")
  ) {
    return database;
  }

  if (!org) {
    throw invalidArgsError(
      "Organization name is required when using a database name (use --org)"
    );
  }

  return `libsql://${database}-${org}.turso.io`;
};

const looksLikeLocalDatabasePath = (input: string): boolean => {
  if (
    input.startsWith("file:") ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//u.test(input)
  ) {
    return false;
  }

  return (
    input === "~" ||
    input.startsWith("~/") ||
    input.startsWith("./") ||
    input.startsWith("../") ||
    input.startsWith("/") ||
    input.includes("/") ||
    input.includes("\\") ||
    /^[a-zA-Z]:[\\/]/u.test(input) ||
    /\.(?<extension>db|sqlite|sqlite3|db3)$/iu.test(input)
  );
};

export const expandHome = (input: string): string => {
  if (input === "~") {
    return homedir();
  }
  if (input.startsWith("~/")) {
    return path.join(homedir(), input.slice(2));
  }
  return input;
};

const ensureLocalDbFileExists = async (filePath: string): Promise<void> => {
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) {
      throw notFoundError(`"${filePath}" is not a file.`);
    }
  } catch (error: unknown) {
    if (error instanceof CliError) {
      throw error;
    }
    throw notFoundError(`Local database file not found: "${filePath}"`);
  }
};

const getTursoSettingsPath = (): string => {
  if (platform() === "darwin") {
    return path.join(
      homedir(),
      "Library/Application Support/turso/settings.json"
    );
  }
  return path.join(homedir(), ".config/turso/settings.json");
};

const getTursoPlatformToken = async (): Promise<string | undefined> => {
  const settingsPath = getTursoSettingsPath();
  try {
    const content = await fs.readFile(settingsPath, "utf-8");
    const settings = JSON.parse(content);
    return settings.token;
  } catch {
    return undefined;
  }
};

const isPlatformToken = (token: string): boolean => {
  try {
    const [header] = token.split(".");
    if (!header) {
      return false;
    }
    const decoded = JSON.parse(Buffer.from(header, "base64url").toString());
    return decoded.alg === "RS256";
  } catch {
    return false;
  }
};

const NON_RETRYABLE_DB_ERROR_CODES = new Set([
  "CLIENT_CLOSED",
  "SQLITE_ERROR",
  "SQLITE_NOTADB",
  "SQLITE_AUTH",
  "SQLITE_CONSTRAINT",
  "SQLITE_MISUSE",
  "SQLITE_READONLY",
  "SQLITE_CORRUPT",
  "SQLITE_CANTOPEN",
  "SQLITE_TOOBIG",
  "SQLITE_RANGE",
  "SQLITE_MISMATCH",
  "URL_INVALID",
  "URL_SCHEME_NOT_SUPPORTED",
]);

const cancelPendingRetriesKey = Symbol.for(
  "turso-introspect.cancelPendingRetries"
);

/**
 * Stops retries of queries already issued on a client from `createDbClient`,
 * leaving the client usable for new queries. Use it before abandoning a group
 * of concurrent queries (e.g. after one of a `Promise.all` rejects) so the
 * siblings do not keep retrying in the background. No-op for other clients.
 */
export const cancelPendingRetries = (client: Client): void => {
  const cancel = (client as { [cancelPendingRetriesKey]?: unknown })[
    cancelPendingRetriesKey
  ];
  if (typeof cancel === "function") {
    cancel();
  }
};

export const isRetryableDbError = (error: unknown): boolean => {
  if (error instanceof CliError) {
    return false;
  }

  if (error && typeof error === "object" && "code" in error) {
    const code = String(error.code);
    if (NON_RETRYABLE_DB_ERROR_CODES.has(code)) {
      return false;
    }
  }

  const message =
    error && typeof error === "object" && "message" in error
      ? String(error.message)
      : String(error);

  if (
    /pragma_(?:table_info|foreign_key_list|index_list|index_info)/iu.test(
      message
    ) &&
    /(?:no such|not found|unavailable|unsupported|not supported)/iu.test(
      message
    )
  ) {
    return false;
  }

  if (
    /client is closed|CLIENT_CLOSED|no such (?:table|column|function|module)|syntax error|file is not a database/iu.test(
      message
    )
  ) {
    return false;
  }

  const httpStatusMatch = message.match(/HTTP status (?<status>\d{3})/u);
  if (httpStatusMatch) {
    const status = Number(httpStatusMatch.groups?.status);
    if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
      return false;
    }
  }

  return true;
};

class TokenExchangeError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "TokenExchangeError";
    this.status = status;
  }
}

export const extractTursoDatabaseName = (
  database: string,
  org: string
): string => {
  if (
    !database.startsWith("libsql://") &&
    !database.startsWith("http://") &&
    !database.startsWith("https://")
  ) {
    return database;
  }

  let parsed: URL;
  try {
    parsed = new URL(database);
  } catch {
    throw invalidArgsError(
      `Cannot infer Turso database name from URL "${database}" for organization "${org}".`
    );
  }

  // Hostnames are `<db>-<org>.turso.io`, optionally with region labels in
  // between (`<db>-<org>.aws-us-east-1.turso.io`), so match on the first label.
  const [firstLabel = ""] = parsed.hostname.split(".");
  const orgSuffix = `-${org}`;
  if (
    parsed.hostname.endsWith(".turso.io") &&
    firstLabel.endsWith(orgSuffix) &&
    firstLabel.length > orgSuffix.length
  ) {
    return firstLabel.slice(0, -orgSuffix.length);
  }

  throw invalidArgsError(
    `Cannot infer Turso database name from URL "${database}" for organization "${org}". Pass the database name with --org or use a database token.`
  );
};

const createDatabaseToken = (
  platformToken: string,
  org: string,
  database: string,
  retryOptions: Pick<RetryOptions, "retries" | "baseDelayMs">
): Promise<string> => {
  const url = `https://api.turso.tech/v1/organizations/${encodeURIComponent(org)}/databases/${encodeURIComponent(database)}/auth/tokens`;
  return withRetry(
    async () => {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${platformToken}`,
          "Content-Type": "application/json",
        },
      });

      if (!response.ok) {
        const text = await response.text();
        throw new TokenExchangeError(
          `Failed to create database token: ${response.status} ${text}`,
          response.status
        );
      }

      const data = (await response.json()) as { jwt: string };
      return data.jwt;
    },
    {
      ...retryOptions,
      shouldRetry: (error) => {
        if (error instanceof TokenExchangeError) {
          return (
            error.status === 408 || error.status === 429 || error.status >= 500
          );
        }
        return true;
      },
    }
  );
};

const getAuthToken = async (
  database: string,
  org: string | undefined,
  tokenFlag: string | undefined,
  retryOptions: Pick<RetryOptions, "retries" | "baseDelayMs">
): Promise<string | undefined> => {
  // Priority: explicit flag > env var > platform token (converted to db token)
  if (tokenFlag) {
    if (isPlatformToken(tokenFlag)) {
      if (!org) {
        throw invalidArgsError(
          "Organization name (--org) is required when using a platform token."
        );
      }
      return createDatabaseToken(
        tokenFlag,
        org,
        extractTursoDatabaseName(database, org),
        retryOptions
      );
    }
    return tokenFlag;
  }

  if (process.env.TURSO_AUTH_TOKEN) {
    const envToken = process.env.TURSO_AUTH_TOKEN;
    if (isPlatformToken(envToken)) {
      if (!org) {
        throw invalidArgsError(
          "Organization name (--org) is required when using a platform token."
        );
      }
      return createDatabaseToken(
        envToken,
        org,
        extractTursoDatabaseName(database, org),
        retryOptions
      );
    }
    return envToken;
  }

  const platformToken = await getTursoPlatformToken();
  if (platformToken && org) {
    return createDatabaseToken(
      platformToken,
      org,
      extractTursoDatabaseName(database, org),
      retryOptions
    );
  }

  return undefined;
};

export const createDbClient = async (
  config: ConnectionConfig
): Promise<Client> => {
  const retryOptions = {
    retries: config.retries ?? 3,
    baseDelayMs: config.retryDelayMs ?? 500,
  };

  let url: string;
  let authToken: string | undefined;

  if (looksLikeLocalDatabasePath(config.database)) {
    const expanded = expandHome(config.database);
    const fullPath = path.isAbsolute(expanded)
      ? expanded
      : path.resolve(expanded);
    await ensureLocalDbFileExists(fullPath);
    url = pathToFileURL(fullPath).toString();
  } else {
    url = resolveDatabaseUrl(config.database, config.org);
  }

  if (!url.startsWith("file:")) {
    authToken = await getAuthToken(
      config.database,
      config.org,
      config.token,
      retryOptions
    );
  }

  const client = createLibsqlClient({
    url,
    authToken,
  });
  let abortController = new AbortController();
  let closed = false;

  // Use Proxy to automatically retry transient execute and batch failures,
  // and abort any in-flight retry backoffs on client.close() or cancelPendingRetries().
  return new Proxy(client, {
    get(target, prop, receiver) {
      if (prop === "close") {
        return () => {
          closed = true;
          if (!abortController.signal.aborted) {
            abortController.abort(new Error("Client is closed"));
          }
          return target.close();
        };
      }

      if (prop === cancelPendingRetriesKey) {
        return () => {
          if (closed) {
            return;
          }
          // Queries already issued hold the old signal; new ones get a fresh one.
          abortController.abort(new Error("Query cancelled"));
          abortController = new AbortController();
        };
      }

      if (prop === "execute" || prop === "batch") {
        const originalMethod = Reflect.get(target, prop, receiver) as (
          ...args: unknown[]
        ) => Promise<unknown>;
        return (...args: unknown[]) =>
          withRetry(() => originalMethod.apply(target, args), {
            ...retryOptions,
            shouldRetry: isRetryableDbError,
            signal: abortController.signal,
          });
      }

      const value = Reflect.get(target, prop, receiver);

      if (typeof value === "function") {
        return value.bind(target);
      }

      return value;
    },
  });
};
