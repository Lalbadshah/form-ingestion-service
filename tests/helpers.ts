import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pool } from "../src/db/pool";
import { IngestedFormSchema } from "../src/forms/schemas/ingested_schema";
import { Emailer, Geocoder } from "../src/providers/ports";

export const resetDatabase = async (): Promise<void> => {
	await pool.query("TRUNCATE jobs, job_steps, job_errors, forms, outbox RESTART IDENTITY CASCADE");
};

export const loadExample = (name: "person_one" | "person_two" | "person_three"): IngestedFormSchema =>
	JSON.parse(readFileSync(join(__dirname, `../src/forms/examples/${name}.json`), "utf8"));

/** No real backoff waits in tests. */
export const noSleep = async (): Promise<void> => undefined;

type Outcome = "ok" | "fail";

/**
 * Providers driven by an explicit script instead of Math.random. The last entry
 * repeats, so ["fail"] means "always fails" and ["fail", "ok"] means "fails
 * once, then succeeds".
 */
export const makeGeocoder = (script: Outcome[] = ["ok"]) => {
	const calls: string[] = [];
	const geocode: Geocoder = async (postcode) => {
		const outcome = script[Math.min(calls.length, script.length - 1)];
		calls.push(postcode);
		return outcome === "ok"
			? { statusCode: 200, body: { longitude: 50.05, latitude: -5.05 } }
			: { statusCode: 500, body: undefined };
	};
	return { geocode, calls };
};

export const makeEmailer = (script: Outcome[] = ["ok"]) => {
	const sent: { to: string; subject: string; body: string }[] = [];
	const attempts: string[] = [];
	const sendEmail: Emailer = async (message) => {
		const outcome = script[Math.min(attempts.length, script.length - 1)];
		attempts.push(message.to);
		if (outcome === "ok") {
			sent.push({ to: message.to, subject: message.subject, body: message.body });
			return { statusCode: 200, body: undefined };
		}
		return { statusCode: 500, body: undefined };
	};
	return { sendEmail, sent, attempts };
};

export const countRows = async (table: string, where = "TRUE"): Promise<number> => {
	const { rows } = await pool.query(`SELECT count(*)::int AS n FROM ${table} WHERE ${where}`);
	return rows[0].n;
};
