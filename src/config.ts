import dotenv from "dotenv";

dotenv.config({ quiet: true });

const int = (value: string | undefined, fallback: number): number => {
	const parsed = Number(value);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

export const config = {
	port: int(process.env.PORT, 3000),
	databaseUrl:
		process.env.NODE_ENV === "test"
			? process.env.TEST_DATABASE_URL ?? "postgres://forms:forms@localhost:55432/forms_test"
			: process.env.DATABASE_URL ?? "postgres://forms:forms@localhost:55432/forms",
	notify: {
		to: process.env.NOTIFY_TO ?? "happyforms@bots.com",
		from: process.env.NOTIFY_FROM ?? "noreply@healthtech1.co.uk",
	},
	// The geocode retry happens inside the request, so it stays short. If it
	// still fails the form is not lost — it is parked as a failed job for /retry.
	geocode: {
		maxAttempts: int(process.env.GEOCODE_MAX_ATTEMPTS, 4),
		baseDelayMs: int(process.env.GEOCODE_BASE_DELAY_MS, 200),
	},
	// The outbox retries outside the request, so it can be much more patient.
	outbox: {
		maxAttempts: int(process.env.OUTBOX_MAX_ATTEMPTS, 10),
		baseDelayMs: int(process.env.OUTBOX_BASE_DELAY_MS, 500),
		pollMs: int(process.env.OUTBOX_POLL_MS, 1000),
		batchSize: int(process.env.OUTBOX_BATCH_SIZE, 20),
	},
};
