import { createHash } from "node:crypto";

// Sorts object keys recursively so a redelivery that differs only in key order
// or whitespace still hashes identically.
const canonicalise = (value: unknown): unknown => {
	if (Array.isArray(value)) {
		return value.map(canonicalise);
	}
	if (value !== null && typeof value === "object") {
		const source = value as Record<string, unknown>;
		return Object.keys(source)
			.sort()
			.reduce<Record<string, unknown>>(
				(acc, key) => {
					acc[key] = canonicalise(source[key]);
					return acc;
				},
				// Object.create(null), not {}: on a literal, a "__proto__" key
				// (which JSON.parse produces) hits the prototype setter and
				// vanishes, so two different payloads would hash alike.
				Object.create(null) as Record<string, unknown>
			);
	}
	return value;
};

export const payloadHash = (payload: unknown): string =>
	createHash("sha256").update(JSON.stringify(canonicalise(payload)) ?? "null").digest("hex");
