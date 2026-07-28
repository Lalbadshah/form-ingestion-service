import { HttpResponse } from "../providers/httpresponse";

export type RetryResult<T> =
	| { ok: true; value: T; attempts: number }
	| { ok: false; attempts: number; statusCode?: number; message: string };

export type RetryOptions = {
	maxAttempts: number;
	baseDelayMs: number;
	/** Injectable so tests do not spend real time asleep. */
	sleep?: (ms: number) => Promise<void>;
	/** Injectable so backoff is deterministic under test. */
	random?: () => number;
};

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const isSuccess = (statusCode: number): boolean => statusCode >= 200 && statusCode < 300;

// Exponential backoff with full jitter, so a burst of retries does not hammer
// the provider in lockstep.
export const backoffDelay = (attempt: number, baseDelayMs: number, random: () => number): number =>
	Math.round(random() * baseDelayMs * 2 ** (attempt - 1));

export const retryHttp = async <T>(
	call: () => Promise<HttpResponse<T>>,
	{ maxAttempts, baseDelayMs, sleep = realSleep, random = Math.random }: RetryOptions
): Promise<RetryResult<T>> => {
	let lastStatus: number | undefined;
	let lastMessage = "no attempts were made";

	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		try {
			const response = await call();
			lastStatus = response.statusCode;

			if (isSuccess(response.statusCode) && response.body !== undefined) {
				return { ok: true, value: response.body, attempts: attempt };
			}

			lastMessage = isSuccess(response.statusCode)
				? `provider returned ${response.statusCode} with an empty body`
				: `provider returned ${response.statusCode}`;
		} catch (error) {
			// A thrown error is as retryable as a 500.
			lastStatus = undefined;
			lastMessage = error instanceof Error ? error.message : String(error);
		}

		if (attempt < maxAttempts) {
			await sleep(backoffDelay(attempt, baseDelayMs, random));
		}
	}

	return { ok: false, attempts: maxAttempts, statusCode: lastStatus, message: lastMessage };
};
