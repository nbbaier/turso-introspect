const sleep = async (ms: number, signal?: AbortSignal): Promise<void> => {
  if (signal?.aborted) {
    throw signal.reason ?? new Error("Operation aborted");
  }

  const { promise, reject, resolve } = Promise.withResolvers<undefined>();
  const onAbort = () => {
    clearTimeout(timer);
    reject(signal?.reason ?? new Error("Operation aborted"));
  };
  const timer = setTimeout(() => {
    signal?.removeEventListener("abort", onAbort);
    resolve(undefined);
  }, ms);
  signal?.addEventListener("abort", onAbort, { once: true });
  await promise;
};

const errorMessage = (error: unknown): string =>
  error && typeof error === "object" && "message" in error
    ? String(error.message)
    : String(error);

export interface RetryOptions {
  retries: number;
  baseDelayMs: number;
  shouldRetry?: (error: unknown) => boolean;
  signal?: AbortSignal;
}

export class RetryError extends Error {
  override readonly cause: unknown;

  constructor(message: string, cause: unknown) {
    super(message);
    this.name = "RetryError";
    this.cause = cause;
  }
}

export const withRetry = <T>(
  fn: () => Promise<T>,
  options: RetryOptions
): Promise<T> => {
  const retries = Number.isFinite(options.retries)
    ? Math.max(0, Math.trunc(options.retries))
    : 0;
  const baseDelayMs = Number.isFinite(options.baseDelayMs)
    ? Math.max(0, options.baseDelayMs)
    : 0;

  const attemptOnce = async (attempt: number): Promise<T> => {
    if (options.signal?.aborted) {
      throw options.signal.reason ?? new Error("Operation aborted");
    }

    try {
      return await fn();
    } catch (error: unknown) {
      if (options.signal?.aborted) {
        throw error;
      }
      if (options.shouldRetry && !options.shouldRetry(error)) {
        throw error;
      }
      if (attempt >= retries) {
        const attempts = retries + 1;
        throw new RetryError(
          `Operation failed after ${attempts} attempt${attempts === 1 ? "" : "s"}: ${errorMessage(error)}`,
          error
        );
      }

      const delayMs = baseDelayMs * 2 ** attempt;
      if (delayMs > 0) {
        await sleep(delayMs, options.signal);
      }
      return attemptOnce(attempt + 1);
    }
  };

  return attemptOnce(0);
};
