import { Queryable, pool } from "../db/pool";
import { TransformedFormSchema } from "../forms/schemas/transformed_schema";

export type StoredForm = TransformedFormSchema & { id: string; jobId: string };

/* eslint-disable @typescript-eslint/no-explicit-any */
const toForm = (row: any): StoredForm => ({
	id: row.id,
	jobId: row.job_id,
	sessionId: row.session_id,
	applicationReference: row.application_reference,
	firstName: row.first_name,
	lastName: row.last_name,
	email: row.email,
	gender: row.gender,
	// DATE comes back as 'YYYY-MM-DD' (see the type parser in db/pool.ts).
	dateOfBirth: new Date(row.date_of_birth),
	phoneNumber: row.phone_number ?? undefined,
	mobileNumber: row.mobile_number,
	addressLine1: row.address_line_1,
	addressLine2: row.address_line_2,
	addressLine3: row.address_line_3 ?? undefined,
	postcode: row.postcode,
	country: row.country,
	longitude: row.longitude,
	latitude: row.latitude,
});

// `created: false` means this session id already has a form — a redelivery
// that slipped past the payload hash. The caller skips the second notification.
export const insertForm = async (
	jobId: string,
	form: TransformedFormSchema,
	db: Queryable = pool
): Promise<{ form: StoredForm; created: boolean }> => {
	const values = [
		jobId,
		form.sessionId,
		form.applicationReference,
		form.firstName,
		form.lastName,
		form.email,
		form.gender,
		// Send the calendar date, never a timestamp, so no timezone can move it.
		form.dateOfBirth.toISOString().slice(0, 10),
		form.phoneNumber ?? null,
		form.mobileNumber,
		form.addressLine1,
		form.addressLine2,
		form.addressLine3 ?? null,
		form.postcode,
		form.country,
		form.longitude,
		form.latitude,
	];

	const inserted = await db.query(
		`INSERT INTO forms (
			job_id, session_id, application_reference, first_name, last_name, email,
			gender, date_of_birth, phone_number, mobile_number, address_line_1,
			address_line_2, address_line_3, postcode, country, longitude, latitude
		 ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
		 ON CONFLICT (session_id) DO NOTHING
		 RETURNING *`,
		values
	);

	if (inserted.rows.length > 0) {
		return { form: toForm(inserted.rows[0]), created: true };
	}

	const existing = await db.query(`SELECT * FROM forms WHERE session_id = $1`, [form.sessionId]);
	return { form: toForm(existing.rows[0]), created: false };
};

// A claim, not a read: selecting and stamping in one statement means a form is
// handed out at most once even with concurrent callers.
export const claimFormsForBot = async (limit: number, db: Queryable = pool): Promise<StoredForm[]> => {
	const { rows } = await db.query(
		`UPDATE forms
		    SET delivered_to_bot_at = now()
		  WHERE id IN (
		        SELECT id FROM forms
		         WHERE delivered_to_bot_at IS NULL
		         ORDER BY created_at ASC
		         LIMIT $1
		         FOR UPDATE SKIP LOCKED
		  )
		 RETURNING *`,
		[limit]
	);
	return rows.map(toForm);
};
