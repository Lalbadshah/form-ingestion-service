import { transformForm } from "../src/forms/transform";
import { validateForm } from "../src/forms/validate";
import { payloadHash } from "../src/lib/hash";
import { backoffDelay, retryHttp } from "../src/lib/retry";
import { loadExample, noSleep } from "./helpers";

const COORDS = { longitude: 50.05, latitude: -5.05 };

describe("payloadHash", () => {
	it("ignores key order, so a reserialised redelivery still looks like a duplicate", () => {
		const a = { session_id: "abc", address: { postcode: "E15 4BZ", country: "UK" } };
		const b = { address: { country: "UK", postcode: "E15 4BZ" }, session_id: "abc" };
		expect(payloadHash(a)).toBe(payloadHash(b));
	});

	it("changes when any value changes", () => {
		expect(payloadHash({ a: 1 })).not.toBe(payloadHash({ a: 2 }));
	});

	it("does not lose a key called __proto__", () => {
		// If canonicalise dropped it, two different forms would hash alike.
		const withA = JSON.parse('{"session_id":"x","__proto__":{"treatment":"A"}}');
		const withB = JSON.parse('{"session_id":"x","__proto__":{"treatment":"B"}}');
		const without = JSON.parse('{"session_id":"x"}');

		expect(payloadHash(withA)).not.toBe(payloadHash(withB));
		expect(payloadHash(withA)).not.toBe(payloadHash(without));
	});
});

describe("validateForm", () => {
	it.each(["person_one", "person_two", "person_three"] as const)("accepts the supplied example %s", (name) => {
		const result = validateForm(loadExample(name));
		expect(result.ok).toBe(true);
	});

	it("accepts unknown fields, so an upstream schema addition cannot break ingestion", () => {
		const form = { ...loadExample("person_one"), nhs_number: "943 476 5919", newNestedThing: { a: 1 } };
		const result = validateForm(form);

		expect(result.ok).toBe(true);
		// The extra data survives rather than being silently dropped.
		expect(result.ok && (result.value as Record<string, unknown>).nhs_number).toBe("943 476 5919");
	});

	it("accepts an 11-digit UK mobile and a malformed-looking phone number", () => {
		// Both appear in the supplied examples. Over-strict formatting rules here
		// would reject real forms the business would rather receive.
		const form = { ...loadExample("person_one"), mobile_number: "07123456789", phone_number: "0001" };
		expect(validateForm(form).ok).toBe(true);
	});

	it("rejects a form whose gender we have no mapping for", () => {
		const result = validateForm({ ...loadExample("person_one"), gender: "non-binary" });

		expect(result.ok).toBe(false);
		expect(result.ok === false && result.issues.map((i) => i.path)).toContain("gender");
	});

	it("rejects an unparsable date of birth and a future one", () => {
		expect(validateForm({ ...loadExample("person_one"), date_of_birth: "not-a-date" }).ok).toBe(false);
		expect(validateForm({ ...loadExample("person_one"), date_of_birth: "3000-01-01" }).ok).toBe(false);
	});

	it("rejects date formats that would be silently misread", () => {
		// All of these parse with new Date() but shift or reorder the day.
		for (const value of ["June 20, 1985", "01/02/1990", "20-06-1985", "1985/06/20"]) {
			expect(validateForm({ ...loadExample("person_one"), date_of_birth: value }).ok).toBe(false);
		}
	});

	it("rejects a date that looks well-formed but does not exist", () => {
		expect(validateForm({ ...loadExample("person_one"), date_of_birth: "1990-02-31" }).ok).toBe(false);
	});

	it("accepts an ISO date regardless of the server timezone", () => {
		const original = process.env.TZ;
		try {
			// Australia/Sydney is far enough east to expose a local-time parse.
			process.env.TZ = "Australia/Sydney";
			const result = validateForm({ ...loadExample("person_one"), date_of_birth: "1985-06-20" });
			expect(result.ok).toBe(true);
			expect(result.ok && new Date(result.value.date_of_birth).toISOString().slice(0, 10)).toBe("1985-06-20");
		} finally {
			process.env.TZ = original;
		}
	});

	it("rejects a missing session id, because it is our idempotency key", () => {
		const { session_id, ...rest } = loadExample("person_one");
		expect(validateForm(rest).ok).toBe(false);
	});

	it("reports every problem at once, so one retry can fix them all", () => {
		const result = validateForm({ session_id: "x" });
		expect(result.ok).toBe(false);
		expect(result.ok === false && result.issues.length).toBeGreaterThan(3);
	});
});

describe("transformForm", () => {
	it("maps the agreed schema onto the transformed schema", () => {
		const result = transformForm(loadExample("person_one"), COORDS);

		expect(result.ok).toBe(true);
		if (!result.ok) return;

		expect(result.value).toMatchObject({
			sessionId: "c8267b77-d796-451e-9948-e82f56412b56",
			applicationReference: "GRU-123089-2026",
			firstName: "John",
			lastName: "Doe",
			gender: "male",
			addressLine1: "Stratford Village Surgery",
			postcode: "E15 4BZ",
			longitude: 50.05,
			latitude: -5.05,
		});
		expect(result.value.dateOfBirth).toEqual(new Date("1990-01-01"));
	});

	it("keeps middle names rather than discarding them", () => {
		const result = transformForm(loadExample("person_two"), COORDS);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.firstName).toBe("Andy James");
		expect(result.value.lastName).toBe("Smith-Jones");
	});

	it("maps gender 'other' to 'prefer-not-to-say'", () => {
		const result = transformForm(loadExample("person_two"), COORDS);
		expect(result.ok && result.value.gender).toBe("prefer-not-to-say");
	});

	it("carries an absent optional field through as undefined", () => {
		const result = transformForm(loadExample("person_three"), COORDS);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.phoneNumber).toBeUndefined();
		expect(result.value.addressLine3).toBeUndefined();
	});

	it("fails rather than guessing when a name cannot be split", () => {
		const result = transformForm({ ...loadExample("person_one"), name: "Cher" }, COORDS);

		expect(result.ok).toBe(false);
		expect(result.ok === false && result.code).toBe("NAME_NOT_SPLITTABLE");
	});
});

describe("retryHttp", () => {
	it("returns the first success without further calls", async () => {
		let calls = 0;
		const result = await retryHttp(
			async () => {
				calls += 1;
				return { statusCode: 200, body: { longitude: 1, latitude: 2 } };
			},
			{ maxAttempts: 4, baseDelayMs: 10, sleep: noSleep }
		);

		expect(result).toEqual({ ok: true, value: { longitude: 1, latitude: 2 }, attempts: 1 });
		expect(calls).toBe(1);
	});

	it("retries a 500 and succeeds on a later attempt", async () => {
		let calls = 0;
		const result = await retryHttp(
			async () => {
				calls += 1;
				return calls < 3 ? { statusCode: 500 } : { statusCode: 200, body: "done" };
			},
			{ maxAttempts: 4, baseDelayMs: 10, sleep: noSleep }
		);

		expect(result.ok).toBe(true);
		expect(result.ok && result.attempts).toBe(3);
	});

	it("gives up after maxAttempts and reports the last status", async () => {
		let calls = 0;
		const result = await retryHttp(
			async () => {
				calls += 1;
				return { statusCode: 500 };
			},
			{ maxAttempts: 3, baseDelayMs: 10, sleep: noSleep }
		);

		expect(result.ok).toBe(false);
		expect(calls).toBe(3);
		expect(result.ok === false && result.statusCode).toBe(500);
	});

	it("treats a thrown error as retryable", async () => {
		let calls = 0;
		const result = await retryHttp(
			async () => {
				calls += 1;
				if (calls < 2) throw new Error("socket hang up");
				return { statusCode: 200, body: "ok" };
			},
			{ maxAttempts: 3, baseDelayMs: 10, sleep: noSleep }
		);

		expect(result.ok).toBe(true);
		expect(calls).toBe(2);
	});

	it("treats a 2xx with no body as a failure", async () => {
		const result = await retryHttp(async () => ({ statusCode: 200, body: undefined }), {
			maxAttempts: 2,
			baseDelayMs: 10,
			sleep: noSleep,
		});

		expect(result.ok).toBe(false);
	});

	it("backs off exponentially", () => {
		const delays = [1, 2, 3, 4].map((attempt) => backoffDelay(attempt, 100, () => 1));
		expect(delays).toEqual([100, 200, 400, 800]);
	});

	it("jitters within the window rather than firing on a fixed schedule", () => {
		expect(backoffDelay(3, 100, () => 0)).toBe(0);
		expect(backoffDelay(3, 100, () => 0.5)).toBe(200);
		expect(backoffDelay(3, 100, () => 1)).toBe(400);
	});
});
