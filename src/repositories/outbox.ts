import { Queryable, pool } from "../db/pool";
import { EmailMessage } from "../providers/ports";

export type OutboxRow = {
	id: string;
	jobId: string;
	formId: string | null;
	message: EmailMessage;
	attempts: number;
	status: "pending" | "sent" | "failed";
};

/* eslint-disable @typescript-eslint/no-explicit-any */
const toOutboxRow = (row: any): OutboxRow => ({
	id: row.id,
	jobId: row.job_id,
	formId: row.form_id,
	message: { to: row.recipient, from: row.sender, subject: row.subject, body: row.body },
	attempts: row.attempts,
	status: row.status,
});

// Must run in the same transaction as the form insert — that is the entire
// guarantee: the notification commits or rolls back with the form it describes.
export const enqueueEmail = async (
	jobId: string,
	formId: string,
	message: EmailMessage,
	db: Queryable
): Promise<void> => {
	await db.query(
		`INSERT INTO outbox (job_id, form_id, recipient, sender, subject, body)
		 VALUES ($1, $2, $3, $4, $5, $6)
		 ON CONFLICT (form_id) WHERE form_id IS NOT NULL DO NOTHING`,
		[jobId, formId, message.to, message.from, message.subject, message.body]
	);
};

// Pushing next_attempt_at forward IS the lease: if the worker dies mid-send the
// row simply becomes due again. SKIP LOCKED lets multiple workers drain safely.
export const claimDueEmails = async (
	limit: number,
	leaseSeconds = 30,
	db: Queryable = pool
): Promise<OutboxRow[]> => {
	const { rows } = await db.query(
		`UPDATE outbox
		    SET next_attempt_at = now() + ($2 || ' seconds')::interval
		  WHERE id IN (
		        SELECT id FROM outbox
		         WHERE status = 'pending' AND next_attempt_at <= now()
		         ORDER BY next_attempt_at ASC
		         LIMIT $1
		         FOR UPDATE SKIP LOCKED
		  )
		 RETURNING *`,
		[limit, leaseSeconds]
	);
	return rows.map(toOutboxRow);
};

export const markEmailSent = async (id: string, db: Queryable = pool): Promise<void> => {
	await db.query(
		`UPDATE outbox
		    SET status = 'sent', sent_at = now(), attempts = attempts + 1, last_error = NULL
		  WHERE id = $1`,
		[id]
	);
};

// Records a failed send and schedules the next; an exhausted row is kept as
// 'failed' rather than deleted, so an operator can requeue it.
export const rescheduleEmail = async (
	id: string,
	delayMs: number,
	error: string,
	maxAttempts: number,
	db: Queryable = pool
): Promise<{ status: "pending" | "failed"; attempts: number }> => {
	const { rows } = await db.query(
		`UPDATE outbox
		    SET attempts = attempts + 1,
		        last_error = $2,
		        status = CASE WHEN attempts + 1 >= $4 THEN 'failed' ELSE 'pending' END,
		        next_attempt_at = now() + ($3 || ' milliseconds')::interval
		  WHERE id = $1
		 RETURNING status, attempts`,
		[id, error, Math.max(0, Math.round(delayMs)), maxAttempts]
	);
	return { status: rows[0].status, attempts: rows[0].attempts };
};

