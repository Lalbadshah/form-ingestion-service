import { z } from "zod";
import { IngestedFormSchema } from "./schemas/ingested_schema";

export type FieldIssue = { path: string; message: string };

export type ValidationResult =
	| { ok: true; value: IngestedFormSchema }
	| { ok: false; issues: FieldIssue[] };

// Dates must arrive as YYYY-MM-DD. Anything new Date() can otherwise parse is
// silently corrupted — "June 20, 1985" shifts a day in local time, "01/02/1990"
// is read US-style — and a wrong date of birth is worse than a parked form.
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

const isIsoCalendarDate = (value: string): boolean => {
	if (!ISO_DATE.test(value)) {
		return false;
	}
	const parsed = new Date(value);
	// Rejects real-looking impossibilities such as 1990-02-31.
	return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
};

// Structural validation only: reject what would corrupt the transformed record,
// nothing cosmetic. looseObject keeps unknown fields so a provider addition
// cannot break ingestion, and phone/postcode formats are not policed — the
// agreed schema says string, so we check string.
export const ingestedFormSchema = z.looseObject({
	session_id: z.string().trim().min(1),
	application_reference: z.string().trim().min(1),
	name: z.string().trim().min(1),
	email: z.email(),
	gender: z.enum(["male", "female", "other"]),
	date_of_birth: z
		.string()
		.refine(isIsoCalendarDate, { message: "must be an unambiguous calendar date in YYYY-MM-DD form" })
		.refine((value) => new Date(value) <= new Date(), { message: "date of birth is in the future" }),
	phone_number: z.string().optional(),
	mobile_number: z.string().trim().min(1),
	address: z.looseObject({
		address_line_1: z.string().trim().min(1),
		address_line_2: z.string().trim().min(1),
		address_line_3: z.string().optional(),
		postcode: z.string().trim().min(1),
		country: z.string().trim().min(1),
	}),
});

// The `as IngestedFormSchema` cast below severs the compile-time link to the
// agreed schema; this assertion restores it, so a gender added to
// ingested_schema.ts fails compilation here instead of failing /retry at runtime.
type Exact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;

const _genderStaysInSyncWithAgreedSchema: Exact<
	z.infer<typeof ingestedFormSchema>["gender"],
	IngestedFormSchema["gender"]
> = true;
void _genderStaysInSyncWithAgreedSchema;

export const validateForm = (input: unknown): ValidationResult => {
	const result = ingestedFormSchema.safeParse(input);

	if (result.success) {
		return { ok: true, value: result.data as IngestedFormSchema };
	}

	return {
		ok: false,
		issues: result.error.issues.map((issue) => ({
			path: issue.path.join(".") || "(root)",
			message: issue.message,
		})),
	};
};
