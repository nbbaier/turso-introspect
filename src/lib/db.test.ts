import { afterEach, describe, expect, test } from "bun:test";

import {
  cancelPendingRetries,
  createDbClient,
  extractTursoDatabaseName,
  isRetryableDbError,
  resolveDatabaseUrl,
} from "./db.js";
import { CliError } from "./errors.js";

const makeJwt = (alg: string): string => {
  const header = Buffer.from(JSON.stringify({ alg, typ: "JWT" })).toString(
    "base64url"
  );
  const payload = Buffer.from(JSON.stringify({ sub: "test" })).toString(
    "base64url"
  );
  return `${header}.${payload}.sig`;
};

describe("resolveDatabaseUrl", () => {
  test.each([
    "libsql://x.turso.io",
    "file:./local.db",
    "http://localhost:8080",
    "https://x.turso.io",
  ])("passes %s through unchanged", (url) => {
    expect(resolveDatabaseUrl(url)).toBe(url);
  });

  test("builds a libsql url from a database name and org", () => {
    expect(resolveDatabaseUrl("mydb", "myorg")).toBe(
      "libsql://mydb-myorg.turso.io"
    );
  });

  test("throws CliError(2) when no org is provided for a bare database name (B6)", () => {
    try {
      resolveDatabaseUrl("mydb");
      throw new Error("should not succeed");
    } catch (error) {
      expect(error).toBeInstanceOf(CliError);
      expect((error as CliError).code).toBe(2);
      expect((error as CliError).message).toContain("--org");
    }
  });
});

describe("isRetryableDbError (B1)", () => {
  test("treats permanent SQLite, pragma TVF, closed client, and HTTP 4xx errors as non-retryable", () => {
    expect(
      isRetryableDbError(new Error("no such table: pragma_table_info"))
    ).toBe(false);
    expect(
      isRetryableDbError(
        Object.assign(new Error("Client is closed"), { code: "CLIENT_CLOSED" })
      )
    ).toBe(false);
    expect(
      isRetryableDbError(new Error("Server returned HTTP status 401"))
    ).toBe(false);
    expect(
      isRetryableDbError(new Error("Server returned HTTP status 404"))
    ).toBe(false);
    expect(isRetryableDbError(new Error("file is not a database"))).toBe(false);
    expect(isRetryableDbError(new CliError("bad args", 2))).toBe(false);
    for (const code of ["SQLITE_TOOBIG", "SQLITE_RANGE", "SQLITE_MISMATCH"]) {
      expect(
        isRetryableDbError(Object.assign(new Error("failed"), { code }))
      ).toBe(false);
    }
  });

  test("treats transient network, 429, and 5xx errors as retryable", () => {
    expect(isRetryableDbError(new Error("fetch failed: ECONNRESET"))).toBe(
      true
    );
    expect(
      isRetryableDbError(new Error("Server returned HTTP status 429"))
    ).toBe(true);
    expect(
      isRetryableDbError(new Error("Server returned HTTP status 503"))
    ).toBe(true);
  });
});

describe("extractTursoDatabaseName (B5)", () => {
  test("passes bare database names through", () => {
    expect(extractTursoDatabaseName("mydb", "myorg")).toBe("mydb");
  });

  test("extracts database name from Turso libsql:// and https:// URLs", () => {
    expect(
      extractTursoDatabaseName("libsql://my-app-db-myorg.turso.io", "myorg")
    ).toBe("my-app-db");
    expect(
      extractTursoDatabaseName("https://mydb-myorg.turso.io", "myorg")
    ).toBe("mydb");
  });

  test("extracts database name from Turso URLs with a region segment", () => {
    expect(
      extractTursoDatabaseName(
        "libsql://my-app-db-myorg.aws-us-east-1.turso.io",
        "myorg"
      )
    ).toBe("my-app-db");
  });

  test("rejects non-Turso URLs when org cannot be matched", () => {
    expect(() =>
      extractTursoDatabaseName("https://db.example.com", "myorg")
    ).toThrow(CliError);
    expect(() =>
      extractTursoDatabaseName("https://mydb-myorg.example.com", "myorg")
    ).toThrow(CliError);
    expect(() =>
      extractTursoDatabaseName("libsql://mydb-other.turso.io", "myorg")
    ).toThrow(CliError);
    expect(() =>
      extractTursoDatabaseName("libsql://-myorg.turso.io", "myorg")
    ).toThrow(CliError);
  });
});

describe("platform token auth state transitions (B4, B5, B6)", () => {
  const originalFetch = globalThis.fetch;
  const originalEnvToken = process.env.TURSO_AUTH_TOKEN;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (originalEnvToken === undefined) {
      delete process.env.TURSO_AUTH_TOKEN;
    } else {
      process.env.TURSO_AUTH_TOKEN = originalEnvToken;
    }
  });

  test("rejects RS256 platform token without --org with CliError(2) (B4)", async () => {
    const platformToken = makeJwt("RS256");

    try {
      await createDbClient({
        database: "libsql://mydb-myorg.turso.io",
        token: platformToken,
      });
      throw new Error("should not succeed");
    } catch (error) {
      expect(error).toBeInstanceOf(CliError);
      expect((error as CliError).code).toBe(2);
      expect((error as CliError).message).toContain("--org");
    }
  });

  test("exchanges platform token using extracted db name for libsql:// URL and retries transient 503 (B5, B6)", async () => {
    const platformToken = makeJwt("RS256");
    const dbToken = makeJwt("HS256");
    const requestedUrls: string[] = [];
    let attempts = 0;

    globalThis.fetch = ((input: string | URL | Request) => {
      requestedUrls.push(String(input));
      attempts += 1;
      if (attempts === 1) {
        return Promise.resolve(
          new Response("service unavailable", { status: 503 })
        );
      }
      return Promise.resolve(Response.json({ jwt: dbToken }));
    }) as unknown as typeof fetch;

    const client = await createDbClient({
      database: "libsql://mydb-myorg.turso.io",
      org: "myorg",
      token: platformToken,
      retries: 2,
      retryDelayMs: 0,
    });
    client.close();

    expect(attempts).toBe(2);
    expect(requestedUrls).toEqual([
      "https://api.turso.tech/v1/organizations/myorg/databases/mydb/auth/tokens",
      "https://api.turso.tech/v1/organizations/myorg/databases/mydb/auth/tokens",
    ]);
  });

  test("does not retry 401 during platform token exchange (B6)", async () => {
    const platformToken = makeJwt("RS256");
    let attempts = 0;

    globalThis.fetch = (() => {
      attempts += 1;
      return Promise.resolve(new Response("unauthorized", { status: 401 }));
    }) as unknown as typeof fetch;

    await expect(
      createDbClient({
        database: "mydb",
        org: "myorg",
        token: platformToken,
        retries: 3,
        retryDelayMs: 0,
      })
    ).rejects.toThrow("401");

    expect(attempts).toBe(1);
  });
});

describe("client proxy close & permanent error handling (B1, B2)", () => {
  test("does not retry permanent SQLite syntax errors on execute (B1)", async () => {
    const client = await createDbClient({
      database: "file::memory:",
      retries: 3,
      retryDelayMs: 500,
    });

    const start = Date.now();
    try {
      await expect(
        client.execute("SELECT * FROM nonexistent_table")
      ).rejects.toThrow();
      expect(Date.now() - start).toBeLessThan(300);
    } finally {
      client.close();
    }
  });

  test("close() aborts a pending retry backoff and stops further attempts (B2)", async () => {
    // Nothing listens on the discard port, so every attempt fails with a retryable network error.
    const client = await createDbClient({
      database: "http://127.0.0.1:9",
      token: "db-token",
      retries: 5,
      retryDelayMs: 5000,
    });

    const start = Date.now();
    const pending = client.execute("SELECT 1");
    setTimeout(() => client.close(), 100);

    await expect(pending).rejects.toThrow("Client is closed");
    expect(Date.now() - start).toBeLessThan(2000);
  });

  test("cancelPendingRetries() stops retries of issued queries but keeps the client usable (B2)", async () => {
    const client = await createDbClient({
      database: "http://127.0.0.1:9",
      token: "db-token",
      retries: 5,
      retryDelayMs: 5000,
    });

    try {
      const start = Date.now();
      const abandoned = client.execute("SELECT 1");
      setTimeout(() => cancelPendingRetries(client), 100);

      await expect(abandoned).rejects.toThrow("Query cancelled");
      expect(Date.now() - start).toBeLessThan(2000);

      // A query issued after the cancel is not pre-aborted: it reaches the
      // network and enters its own backoff, which only close() ends.
      const next = client.execute("SELECT 1");
      setTimeout(() => client.close(), 100);
      await expect(next).rejects.toThrow("Client is closed");
    } finally {
      client.close();
    }
  });
});
