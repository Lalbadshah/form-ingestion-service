import request from "supertest";
import { createApp } from "../src/app";
import { closePool, pool } from "../src/db/pool";
import { drainOutbox } from "../src/outbox/worker";
import * as jobsRepo from "../src/repositories/jobs";
import { countRows, loadExample, makeEmailer, makeGeocoder, noSleep, resetDatabase } from "./helpers";

/** Backoff with the jitter pinned to zero, so a rescheduled email is due again immediately. */
const NO_BACKOFF = { random: () => 0 };

beforeEach(resetDatabase);
afterAll(closePool);

describe("POST /ingest", () => {
	it("ingests, geocodes, transforms and stores a form", async () => {
		const geocoder = makeGeocoder(["ok"]);
		const app = createApp({ geocode: geocoder.geocode, sleep: noSleep });

		const response = await request(app).post("/ingest").send(loadExample("person_one"));

		expect(response.status).toBe(202);
		expect(response.body).toMatchObject({ status: "completed", duplicate: false });
		expect(geocoder.calls).toEqual(["E15 4BZ"]);

		const { rows } = await pool.query("SELECT * FROM forms");
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			session_id: "c8267b77-d796-451e-9948-e82f56412b56",
			first_name: "John",
			last_name: "Doe",
			gender: "male",
			postcode: "E15 4BZ",
			longitude: 50.05,
			latitude: -5.05,
		});
		// A date, not a timestamp shifted by whatever timezone the box is in.
		expect(rows[0].date_of_birth).toBe("1990-01-01");
	});

	it("stores the raw payload before validating, so a bad form is never lost", async () => {
		const app = createApp({ geocode: makeGeocoder(["ok"]).geocode, sleep: noSleep });
		const drifted = { ...loadExample("person_one"), gender: "non-binary" };

		const response = await request(app).post("/ingest").send(drifted);

		// Accepted, not rejected: we have custody of the form and can replay it.
		expect(response.status).toBe(202);
		expect(response.body).toMatchObject({ status: "failed", failedStep: "validate" });
		expect(response.body.error.code).toBe("SCHEMA_MISMATCH");

		const { rows } = await pool.query("SELECT status, raw_payload FROM jobs");
		expect(rows).toHaveLength(1);
		expect(rows[0].status).toBe("failed");
		expect(rows[0].raw_payload.gender).toBe("non-binary");
		expect(await countRows("forms")).toBe(0);
	});

	it("records an error row that names the offending field", async () => {
		const app = createApp({ geocode: makeGeocoder(["ok"]).geocode, sleep: noSleep });
		const { body } = await request(app)
			.post("/ingest")
			.send({ ...loadExample("person_one"), date_of_birth: "not-a-date" });

		const audit = await request(app).get(`/jobs/${body.jobId}`);
		expect(audit.body.errors).toHaveLength(1);
		expect(audit.body.errors[0].code).toBe("SCHEMA_MISMATCH");
		expect(JSON.stringify(audit.body.errors[0].details)).toContain("date_of_birth");
	});

	it("rejects a body that is not a JSON object", async () => {
		const app = createApp({ geocode: makeGeocoder(["ok"]).geocode, sleep: noSleep });

		const response = await request(app).post("/ingest").send([1, 2, 3]);

		expect(response.status).toBe(400);
		expect(await countRows("jobs")).toBe(0);
	});
});

// A request we cannot read is not a form we have taken custody of: nothing may
// be written for any of these.
describe("unreadable requests", () => {
	const app = () => createApp({ geocode: makeGeocoder(["ok"]).geocode, sleep: noSleep });

	it("rejects malformed JSON without storing anything", async () => {
		const response = await request(app())
			.post("/ingest")
			.set("Content-Type", "application/json")
			.send('{"session_id": ');

		expect(response.status).toBe(400);
		expect(response.body.error).toBe("malformed JSON body");
		expect(await countRows("jobs")).toBe(0);
	});

	it("rejects a JSON primitive", async () => {
		const response = await request(app()).post("/ingest").set("Content-Type", "application/json").send("42");

		expect(response.status).toBe(400);
		expect(await countRows("jobs")).toBe(0);
	});

	it("refuses a body the JSON parser never handled, rather than inventing an empty one", async () => {
		// body-parser leaves req.body as {} here; storing that would dedupe every
		// such request onto a single poisoned job.
		const response = await request(app()).post("/ingest").set("Content-Type", "text/plain").send("hello");

		expect(response.status).toBe(415);
		expect(await countRows("jobs")).toBe(0);
	});

	it("refuses a content type the parser declines even though it looks like JSON", async () => {
		const response = await request(app())
			.post("/ingest")
			.set("Content-Type", "application/vnd.api+json")
			.send('{"session_id":"x"}');

		expect(response.status).toBe(415);
		expect(await countRows("jobs")).toBe(0);
	});

	it("rejects an empty body", async () => {
		const response = await request(app()).post("/ingest").set("Content-Type", "application/json").send("");

		expect(response.status).toBe(400);
		expect(await countRows("jobs")).toBe(0);
	});

	it("preserves body-parser's own status instead of reporting 500", async () => {
		// An unreadable encoding is the caller's problem (415), not ours.
		const response = await request(app())
			.post("/ingest")
			.set("Content-Type", "application/json")
			.set("Content-Encoding", "bogus")
			.send("{}");

		expect(response.status).toBe(415);
		expect(await countRows("jobs")).toBe(0);
	});

	it("stores the exact bytes received, not a re-serialised copy", async () => {
		const raw = '{"session_id":"raw-1","gender":"male"}';
		await request(app()).post("/ingest").set("Content-Type", "application/json").send(raw);

		const { rows } = await pool.query("SELECT raw_body FROM jobs");
		expect(rows[0].raw_body).toBe(raw);
	});

	it("answers 500 rather than taking the process down when the database fails", async () => {
		// Unwrapped, the rejection is fatal and supertest sees a socket hang up.
		const failing = jest
			.spyOn(jobsRepo, "createOrFindJob")
			.mockRejectedValue(new Error("connect ECONNREFUSED"));
		const quiet = jest.spyOn(console, "error").mockImplementation(() => undefined);

		const response = await request(app()).post("/ingest").send(loadExample("person_one"));

		expect(response.status).toBe(500);
		expect(response.body).toEqual({ error: "internal server error" });

		failing.mockRestore();
		quiet.mockRestore();
	});
});

describe("geocoding failures", () => {
	it("parks the form for retry when geocoding stays down", async () => {
		const geocoder = makeGeocoder(["fail"]);
		const app = createApp({ geocode: geocoder.geocode, sleep: noSleep });

		const response = await request(app).post("/ingest").send(loadExample("person_one"));

		expect(response.status).toBe(202);
		expect(response.body).toMatchObject({ status: "failed", failedStep: "geocode" });
		// Retried within the request before giving up.
		expect(geocoder.calls.length).toBeGreaterThan(1);
		// Parked, not dropped.
		expect(await countRows("jobs", "status = 'failed'")).toBe(1);
		expect(await countRows("forms")).toBe(0);
	});

	it("recovers on its own when geocoding is only briefly down", async () => {
		const geocoder = makeGeocoder(["fail", "fail", "ok"]);
		const app = createApp({ geocode: geocoder.geocode, sleep: noSleep });

		const response = await request(app).post("/ingest").send(loadExample("person_one"));

		expect(response.body.status).toBe("completed");
		expect(geocoder.calls).toHaveLength(3);
	});
});

describe("duplicate delivery", () => {
	it("returns the original job when the same bytes arrive twice", async () => {
		const geocoder = makeGeocoder(["ok"]);
		const app = createApp({ geocode: geocoder.geocode, sleep: noSleep });
		const form = loadExample("person_one");

		const first = await request(app).post("/ingest").send(form);
		const second = await request(app).post("/ingest").send(form);

		expect(second.status).toBe(200);
		expect(second.body).toMatchObject({ duplicate: true, jobId: first.body.jobId });
		// The second delivery did no work at all.
		expect(geocoder.calls).toHaveLength(1);
		expect(await countRows("jobs")).toBe(1);
		expect(await countRows("forms")).toBe(1);
	});

	it("deduplicates a redelivery whose keys were reordered", async () => {
		const app = createApp({ geocode: makeGeocoder(["ok"]).geocode, sleep: noSleep });
		const form = loadExample("person_one");
		const reordered = Object.fromEntries(Object.entries(form).reverse());

		await request(app).post("/ingest").send(form);
		const second = await request(app).post("/ingest").send(reordered);

		expect(second.body.duplicate).toBe(true);
		expect(await countRows("jobs")).toBe(1);
	});

	it("never gives the FORM-BOT the same form twice, even when the bytes differ", async () => {
		const app = createApp({ geocode: makeGeocoder(["ok"]).geocode, sleep: noSleep });
		const form = loadExample("person_one");

		await request(app).post("/ingest").send(form);
		// Same session id, different payload: gets past the hash, caught by the
		// UNIQUE constraint on forms.session_id.
		const second = await request(app)
			.post("/ingest")
			.send({ ...form, email: "john.doe.corrected@example.com" });

		expect(second.body).toMatchObject({ status: "completed", duplicate: true });
		expect(await countRows("jobs")).toBe(2);
		expect(await countRows("forms")).toBe(1);
		// Critically: one form means one notification, not two.
		expect(await countRows("outbox")).toBe(1);
	});

	it("survives concurrent delivery of the same form", async () => {
		const app = createApp({ geocode: makeGeocoder(["ok"]).geocode, sleep: noSleep });
		const form = loadExample("person_one");

		await Promise.all([
			request(app).post("/ingest").send(form),
			request(app).post("/ingest").send(form),
			request(app).post("/ingest").send(form),
		]);

		expect(await countRows("jobs")).toBe(1);
		expect(await countRows("forms")).toBe(1);
		expect(await countRows("outbox")).toBe(1);
	});
});

describe("POST /retry", () => {
	it("replays a parked form once the provider recovers", async () => {
		const failing = makeGeocoder(["fail"]);
		const ingestApp = createApp({ geocode: failing.geocode, sleep: noSleep });
		const { body } = await request(ingestApp).post("/ingest").send(loadExample("person_one"));
		expect(body.status).toBe("failed");

		const working = makeGeocoder(["ok"]);
		const retryApp = createApp({ geocode: working.geocode, sleep: noSleep });
		const retried = await request(retryApp).post(`/retry/${body.jobId}`);

		expect(retried.status).toBe(200);
		expect(retried.body.status).toBe("completed");
		expect(await countRows("forms")).toBe(1);
		expect(await countRows("outbox")).toBe(1);
	});

	it("resumes from the failed step instead of redoing successful ones", async () => {
		// Validation and geocoding succeed; the transform cannot split "Cher".
		const first = makeGeocoder(["ok"]);
		const ingestApp = createApp({ geocode: first.geocode, sleep: noSleep });
		const { body } = await request(ingestApp)
			.post("/ingest")
			.send({ ...loadExample("person_one"), name: "Cher" });

		expect(body).toMatchObject({ status: "failed", failedStep: "transform" });
		expect(first.calls).toHaveLength(1);

		const second = makeGeocoder(["ok"]);
		const retryApp = createApp({ geocode: second.geocode, sleep: noSleep });
		await request(retryApp).post(`/retry/${body.jobId}`);

		// The stored geocode result was reused: no second call to the provider.
		expect(second.calls).toHaveLength(0);
	});

	it("keeps every error across attempts, not just the latest", async () => {
		const app = createApp({ geocode: makeGeocoder(["fail"]).geocode, sleep: noSleep });
		const { body } = await request(app).post("/ingest").send(loadExample("person_one"));

		await request(app).post(`/retry/${body.jobId}`);
		const audit = await request(app).get(`/jobs/${body.jobId}`);

		expect(audit.body.errors.length).toBe(2);
		expect(audit.body.errors.map((e: { attempt: number }) => e.attempt)).toEqual([1, 2]);
		expect(audit.body.attempts).toBe(2);
	});

	it("replays the whole backlog in one call", async () => {
		const failing = createApp({ geocode: makeGeocoder(["fail"]).geocode, sleep: noSleep });
		await request(failing).post("/ingest").send(loadExample("person_one"));
		await request(failing).post("/ingest").send(loadExample("person_two"));

		const working = createApp({ geocode: makeGeocoder(["ok"]).geocode, sleep: noSleep });
		const response = await request(working).post("/retry");

		expect(response.body).toMatchObject({ attempted: 2, completed: 2, failed: 0 });
		expect(await countRows("forms")).toBe(2);
	});

	it("lets exactly one of several simultaneous retries take the job", async () => {
		const failing = createApp({ geocode: makeGeocoder(["fail"]).geocode, sleep: noSleep });
		const { body } = await request(failing).post("/ingest").send(loadExample("person_one"));

		const working = createApp({ geocode: makeGeocoder(["ok"]).geocode, sleep: noSleep });
		const responses = await Promise.all(
			Array.from({ length: 5 }, () => request(working).post(`/retry/${body.jobId}`))
		);

		expect(responses.filter((r) => r.status === 200)).toHaveLength(1);
		expect(responses.filter((r) => r.status === 409)).toHaveLength(4);
		expect(await countRows("forms")).toBe(1);
		expect(await countRows("outbox")).toBe(1);
	});

	it("refuses to retry a job that already succeeded", async () => {
		const app = createApp({ geocode: makeGeocoder(["ok"]).geocode, sleep: noSleep });
		const { body } = await request(app).post("/ingest").send(loadExample("person_one"));

		const response = await request(app).post(`/retry/${body.jobId}`);

		expect(response.status).toBe(409);
		expect(await countRows("forms")).toBe(1);
	});
});

describe("guaranteed notification", () => {
	const ingestOne = async () => {
		const app = createApp({ geocode: makeGeocoder(["ok"]).geocode, sleep: noSleep });
		await request(app).post("/ingest").send(loadExample("person_one"));
	};

	it("commits the notification with the form, before any send is attempted", async () => {
		await ingestOne();

		expect(await countRows("outbox", "status = 'pending'")).toBe(1);
		const { rows } = await pool.query("SELECT recipient, subject FROM outbox");
		expect(rows[0].recipient).toBe("happyforms@bots.com");
		expect(rows[0].subject).toContain("GRU-123089-2026");
	});

	it("keeps the email pending across failed sends until it succeeds", async () => {
		await ingestOne();

		const failing = makeEmailer(["fail"]);
		expect(await drainOutbox(failing.sendEmail, NO_BACKOFF)).toMatchObject({ sent: 0, rescheduled: 1 });
		expect(await countRows("outbox", "status = 'pending'")).toBe(1);

		const working = makeEmailer(["ok"]);
		expect(await drainOutbox(working.sendEmail, NO_BACKOFF)).toMatchObject({ sent: 1 });

		expect(working.sent).toHaveLength(1);
		expect(working.sent[0].to).toBe("happyforms@bots.com");
		expect(await countRows("outbox", "status = 'sent'")).toBe(1);
	});

	it("does not resend an email that already went out", async () => {
		await ingestOne();

		const emailer = makeEmailer(["ok"]);
		await drainOutbox(emailer.sendEmail, NO_BACKOFF);
		await drainOutbox(emailer.sendEmail, NO_BACKOFF);

		expect(emailer.sent).toHaveLength(1);
	});

	it("gives up only after the configured attempts, and keeps the row for inspection", async () => {
		await ingestOne();

		const failing = makeEmailer(["fail"]);
		for (let i = 0; i < 3; i++) {
			await drainOutbox(failing.sendEmail, { ...NO_BACKOFF, maxAttempts: 3 });
		}

		expect(failing.attempts).toHaveLength(3);
		expect(await countRows("outbox", "status = 'failed'")).toBe(1);
		const { rows } = await pool.query("SELECT attempts, last_error FROM outbox");
		expect(rows[0].attempts).toBe(3);
		expect(rows[0].last_error).toContain("500");
	});
});

describe("GET /forms/ready", () => {
	it("hands each form to exactly one caller", async () => {
		const app = createApp({ geocode: makeGeocoder(["ok"]).geocode, sleep: noSleep });
		await request(app).post("/ingest").send(loadExample("person_one"));
		await request(app).post("/ingest").send(loadExample("person_three"));

		const first = await request(app).get("/forms/ready");
		expect(first.body.count).toBe(2);

		// The FORM-BOT asking again must not be given the same work twice.
		const second = await request(app).get("/forms/ready");
		expect(second.body.count).toBe(0);
	});

	it("gives disjoint sets to bots polling at the same moment", async () => {
		// The sequential test above would also pass against a naive
		// select-then-update with no locking. This one would not.
		const app = createApp({ geocode: makeGeocoder(["ok"]).geocode, sleep: noSleep });
		for (const person of ["person_one", "person_two", "person_three"] as const) {
			await request(app).post("/ingest").send(loadExample(person));
		}

		const claims = await Promise.all([
			request(app).get("/forms/ready"),
			request(app).get("/forms/ready"),
			request(app).get("/forms/ready"),
		]);

		const handedOut = claims.flatMap((r) => r.body.forms.map((f: { id: string }) => f.id));
		expect(handedOut).toHaveLength(3);
		expect(new Set(handedOut).size).toBe(3);
	});
});

// A process that dies mid-pipeline leaves a job claimed but unfinished; without
// this recovery path such a job would be unreachable forever.
describe("recovery from an abandoned job", () => {
	const stallJob = async (jobId: string, status: "pending" | "processing") => {
		await pool.query(
			`UPDATE jobs SET status = $2, updated_at = now() - interval '10 minutes' WHERE id = $1`,
			[jobId, status]
		);
	};

	it.each(["processing", "pending"] as const)("replays a job abandoned in %s", async (status) => {
		const failing = createApp({ geocode: makeGeocoder(["fail"]).geocode, sleep: noSleep });
		const { body } = await request(failing).post("/ingest").send(loadExample("person_one"));
		await stallJob(body.jobId, status);

		const working = createApp({ geocode: makeGeocoder(["ok"]).geocode, sleep: noSleep });
		const response = await request(working).post(`/retry/${body.jobId}`);

		expect(response.body.status).toBe("completed");
		expect(await countRows("forms")).toBe(1);
	});

	it("includes abandoned jobs in the backlog sweep", async () => {
		const failing = createApp({ geocode: makeGeocoder(["fail"]).geocode, sleep: noSleep });
		const { body } = await request(failing).post("/ingest").send(loadExample("person_one"));
		await stallJob(body.jobId, "processing");

		const working = createApp({ geocode: makeGeocoder(["ok"]).geocode, sleep: noSleep });
		const response = await request(working).post("/retry");

		expect(response.body).toMatchObject({ attempted: 1, completed: 1 });
	});

	it("leaves a job that is genuinely still running alone", async () => {
		const app = createApp({ geocode: makeGeocoder(["fail"]).geocode, sleep: noSleep });
		const { body } = await request(app).post("/ingest").send(loadExample("person_one"));
		// Freshly touched, so its owner is presumed alive.
		await pool.query(`UPDATE jobs SET status = 'processing', updated_at = now() WHERE id = $1`, [body.jobId]);

		expect((await request(app).post(`/retry/${body.jobId}`)).status).toBe(409);
		expect((await request(app).post("/retry")).body.attempted).toBe(0);
	});
});

describe("payloads Postgres cannot store verbatim", () => {
	it("keeps a form containing a NUL character instead of losing it", async () => {
		// Legal JSON that jsonb refuses; unscrubbed, the form would be lost.
		const app = createApp({ geocode: makeGeocoder(["ok"]).geocode, sleep: noSleep });
		const form = { ...loadExample("person_one"), name: "John\u0000 Doe" };

		const response = await request(app).post("/ingest").send(form);

		expect(response.status).toBe(202);
		expect(response.body.status).toBe("completed");
		expect(await countRows("jobs")).toBe(1);

		const { rows } = await pool.query("SELECT first_name, last_name FROM forms");
		expect(rows[0].first_name).toBe("John");
		expect(rows[0].last_name).toBe("Doe");
	});
});
