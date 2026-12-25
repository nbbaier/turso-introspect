import { describe, expect, test } from "bun:test";
import { RetryError, withRetry } from "./retry.js";

describe("withRetry", () => {
	test("resolves immediately on first success", async () => {
		let calls = 0;
		const result = await withRetry(
			async () => {
				calls++;
				return "ok";
			},
			{ retries: 3, baseDelayMs: 0 },
		);

		expect(result).toBe("ok");
		expect(calls).toBe(1);
	});

	test("fails twice then succeeds", async () => {
		let calls = 0;
		const result = await withRetry(
			async () => {
				calls++;
				if (calls < 3) {
					throw new Error("transient");
				}
				return "ok";
			},
			{ retries: 3, baseDelayMs: 0 },
		);

		expect(result).toBe("ok");
		expect(calls).toBe(3);
	});

	test("throws RetryError when all attempts fail", async () => {
		const lastError = new Error("boom");
		let calls = 0;

		await expect(
			withRetry(
				async () => {
					calls++;
					throw lastError;
				},
				{ retries: 2, baseDelayMs: 0 },
			),
		).rejects.toThrow(RetryError);

		expect(calls).toBe(3);

		try {
			await withRetry(
				async () => {
					throw lastError;
				},
				{ retries: 2, baseDelayMs: 0 },
			);
		} catch (error) {
			expect(error).toBeInstanceOf(RetryError);
			expect((error as RetryError).message).toContain("after 3 attempts");
			expect((error as RetryError).cause).toBe(lastError);
		}
	});

	test("retries: 0 makes exactly one attempt", async () => {
		const lastError = new Error("boom");
		let calls = 0;

		try {
			await withRetry(
				async () => {
					calls++;
					throw lastError;
				},
				{ retries: 0, baseDelayMs: 0 },
			);
			throw new Error("should not resolve");
		} catch (error) {
			expect(error).toBeInstanceOf(RetryError);
			expect((error as RetryError).message).toContain("after 1 attempt");
		}

		expect(calls).toBe(1);
	});

	test("handles NaN and fractional retries safely (B3)", async () => {
		let nanCalls = 0;
		try {
			await withRetry(
				async () => {
					nanCalls++;
					throw new Error("fail");
				},
				{ retries: Number.NaN, baseDelayMs: 0 },
			);
			throw new Error("should not resolve");
		} catch (error) {
			expect(error).toBeInstanceOf(RetryError);
			expect((error as RetryError).message).toContain("after 1 attempt:");
		}
		expect(nanCalls).toBe(1);

		let fracCalls = 0;
		try {
			await withRetry(
				async () => {
					fracCalls++;
					throw new Error("fail");
				},
				{ retries: 1.5, baseDelayMs: 0 },
			);
			throw new Error("should not resolve");
		} catch (error) {
			expect(error).toBeInstanceOf(RetryError);
			expect((error as RetryError).message).toContain("after 2 attempts:");
		}
		expect(fracCalls).toBe(2);
	});

	test("does not retry when shouldRetry returns false (B1)", async () => {
		const permanentError = new Error("no such table: pragma_table_info");
		let calls = 0;

		await expect(
			withRetry(
				async () => {
					calls++;
					throw permanentError;
				},
				{
					retries: 3,
					baseDelayMs: 500,
					shouldRetry: () => false,
				},
			),
		).rejects.toBe(permanentError);

		expect(calls).toBe(1);
	});

	test("aborts pending backoff immediately when signal aborts (B2)", async () => {
		const controller = new AbortController();
		let calls = 0;

		const start = Date.now();
		const promise = withRetry(
			async () => {
				calls++;
				setTimeout(() => controller.abort(new Error("Client is closed")), 10);
				throw new Error("transient");
			},
			{
				retries: 3,
				baseDelayMs: 5000,
				signal: controller.signal,
			},
		);

		await expect(promise).rejects.toThrow("Client is closed");
		const elapsed = Date.now() - start;
		expect(calls).toBe(1);
		expect(elapsed).toBeLessThan(500);
	});
});
