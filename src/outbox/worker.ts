import { config } from "../config";
import { backoffDelay } from "../lib/retry";
import { Emailer } from "../providers/ports";
import { claimDueEmails, markEmailSent, rescheduleEmail } from "../repositories/outbox";

export type DrainResult = { sent: number; rescheduled: number; abandoned: number };

export type DrainOptions = {
	batchSize?: number;
	maxAttempts?: number;
	baseDelayMs?: number;
	random?: () => number;
};

// One attempt per row per drain — the retry schedule lives in the database
// (next_attempt_at), so a restart mid-backoff loses nothing.
export const drainOutbox = async (send: Emailer, options: DrainOptions = {}): Promise<DrainResult> => {
	const {
		batchSize = config.outbox.batchSize,
		maxAttempts = config.outbox.maxAttempts,
		baseDelayMs = config.outbox.baseDelayMs,
		random = Math.random,
	} = options;

	const due = await claimDueEmails(batchSize);
	const result: DrainResult = { sent: 0, rescheduled: 0, abandoned: 0 };

	await Promise.all(
		due.map(async (row) => {
			let failure: string | null = null;

			try {
				const response = await send(row.message);
				if (response.statusCode >= 200 && response.statusCode < 300) {
					await markEmailSent(row.id);
					result.sent += 1;
					return;
				}
				failure = `provider returned ${response.statusCode}`;
			} catch (error) {
				failure = error instanceof Error ? error.message : String(error);
			}

			const { status } = await rescheduleEmail(
				row.id,
				backoffDelay(row.attempts + 1, baseDelayMs, random),
				failure,
				maxAttempts
			);

			if (status === "failed") {
				result.abandoned += 1;
				console.error(`outbox ${row.id} abandoned after ${maxAttempts} attempts: ${failure}`);
			} else {
				result.rescheduled += 1;
			}
		})
	);

	return result;
};

// Polls the outbox; the re-entrancy guard matters because a send can take
// longer than the poll interval.
export const startOutboxWorker = (send: Emailer, intervalMs = config.outbox.pollMs): (() => void) => {
	let running = false;

	const timer = setInterval(async () => {
		if (running) {
			return;
		}
		running = true;
		try {
			await drainOutbox(send);
		} catch (error) {
			console.error("outbox drain failed:", error);
		} finally {
			running = false;
		}
	}, intervalMs);

	// Do not keep the event loop alive on account of the poller.
	timer.unref();

	return () => clearInterval(timer);
};
