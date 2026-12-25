function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) {
		return Promise.reject(signal.reason ?? new Error("Operation aborted"));
	}

	return new Promise((resolve, reject) => {
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal?.reason ?? new Error("Operation aborted"));
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

function errorMessage(error: unknown): string {
	return error && typeof error === "object" && "message" in error
		? String(error.message)
		: String(error);
}

export interface RetryOptions {
	retries: number;
	baseDelayMs: number;
	shouldRetry?: (error: unknown) => boolean;
	signal?: AbortSignal;
}

export class RetryError extends Error {
	constructor(
		message: string,
		public override cause: unknown,
	) {
		super(message);
		this.name = "RetryError";
	}
}

export async function withRetry<T>(
	fn: () => Promise<T>,
	options: RetryOptions,
): Promise<T> {
	const retries = Number.isFinite(options.retries)
		? Math.max(0, Math.trunc(options.retries))
		: 0;
	const baseDelayMs = Number.isFinite(options.baseDelayMs)
		? Math.max(0, options.baseDelayMs)
		: 0;

	let lastError: unknown;
	for (let attempt = 0; attempt <= retries; attempt++) {
		if (options.signal?.aborted) {
			throw options.signal.reason ?? new Error("Operation aborted");
		}

		try {
			return await fn();
		} catch (error: unknown) {
			lastError = error;
			if (options.signal?.aborted) {
				throw error;
			}
			if (options.shouldRetry && !options.shouldRetry(error)) {
				throw error;
			}
			if (attempt >= retries) break;

			const delayMs = baseDelayMs * 2 ** attempt;
			if (delayMs > 0) {
				await sleep(delayMs, options.signal);
			}
		}
	}

	const attempts = retries + 1;
	throw new RetryError(
		`Operation failed after ${attempts} attempt${attempts === 1 ? "" : "s"}: ${errorMessage(lastError)}`,
		lastError,
	);
}
