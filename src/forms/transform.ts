import { Coordinates } from "../providers/ports";
import { IngestedFormSchema } from "./schemas/ingested_schema";
import { TransformedFormSchema } from "./schemas/transformed_schema";

export type TransformResult =
	| { ok: true; value: TransformedFormSchema }
	| { ok: false; code: string; message: string };

// Exhaustive Record: a gender added to ingested_schema.ts stops compiling here
// rather than silently producing an undefined column value.
const GENDER: Record<IngestedFormSchema["gender"], TransformedFormSchema["gender"]> = {
	male: "male",
	female: "female",
	other: "prefer-not-to-say",
};

// Last token becomes the surname, everything before it the forename(s), so
// middle names are kept rather than dropped. A single-token name has no
// non-arbitrary split — it fails and waits for /retry rather than guessing.
const splitName = (name: string): { firstName: string; lastName: string } | null => {
	const parts = name.trim().split(/\s+/).filter(Boolean);
	if (parts.length < 2) {
		return null;
	}
	return {
		firstName: parts.slice(0, -1).join(" "),
		lastName: parts[parts.length - 1],
	};
};

export const transformForm = (form: IngestedFormSchema, coordinates: Coordinates): TransformResult => {
	const name = splitName(form.name);
	if (!name) {
		return {
			ok: false,
			code: "NAME_NOT_SPLITTABLE",
			message: `cannot derive a first and last name from "${form.name}"`,
		};
	}

	return {
		ok: true,
		value: {
			sessionId: form.session_id,
			applicationReference: form.application_reference,
			firstName: name.firstName,
			lastName: name.lastName,
			email: form.email,
			gender: GENDER[form.gender],
			dateOfBirth: new Date(form.date_of_birth),
			phoneNumber: form.phone_number,
			mobileNumber: form.mobile_number,
			addressLine1: form.address.address_line_1,
			addressLine2: form.address.address_line_2,
			addressLine3: form.address.address_line_3,
			postcode: form.address.postcode,
			country: form.address.country,
			longitude: coordinates.longitude,
			latitude: coordinates.latitude,
		},
	};
};
