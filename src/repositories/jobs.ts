import { Queryable, pool } from "../db/pool";
import { payloadHash } from "../lib/hash";

export type JobStatus = "pending" | "processing" | "completed" | "failed";
export type PipelineStep = "validate" | "geocode" | "transform" | "persist";
export type JobStage = PipelineStep | "received" | "completed";

export type Job = {
	id: string;
	payloadHash: string;
	rawPayload: unknown;
	rawBody: string;
	status: JobStatus;
	currentStep: JobStage;
	attempts: number;
	sessionId: string | null;
	createdAt: Date;
	updatedAt: Date;
};

export type JobError = {
	step: string;
	attempt: number;
	code: string;
	message: string;
	details: unknown;
	createdAt: Date;
};

/* eslint-disable @typescript-eslint/no-explicit-any */
const toJob = (row: any): Job => ({
	id: row.id,
	payloadHash: row.payload_hash,
	rawPayload: row.raw_payload,
	rawBody: row.raw_body,
	status: row.status,
	currentStep: row.current_step,
	attempts: row.attempts,
	sessionId: row.session_id,
	createdAt: row.created_at,
	updatedAt: row.updated_at,
});

// U+0000 is legal JSON but jsonb rejects it — unscrubbed, the INSERT throws
// before any row exists and the form is lost. Only the parsed payload is
// scrubbed; raw_body keeps the bytes as received.
const stripNullCharacters = (value: unknown): unknown => {
	if (typeof value === "string") {
		return value.replace(/\u0000/g, "");
	}
	if (Array.isArray(value)) {
		return value.map(stripNullCharacters);
	}
	if (value !== null && typeof value === "object") {
		const source = value as Record<string, unknown>;
		return Object.keys(source).reduce<Record<string, unknown>>(
			(acc, key) => {
				acc[key.replace(/\u0000/g, "")] = stripNullCharacters(source[key]);
				return acc;
			},
			Object.create(null) as Record<string, unknown>
		);
	}
	return value;
};

// The UNIQUE constraint on payload_hash decides duplicate races, not a prior
// SELECT: one insert wins, the loser reads back the winner's job.
export const createOrFindJob = async (
	payload: unknown,
	rawBody: string,
	db: Queryable = pool
): Promise<{ job: Job; created: boolean }> => {
	const storable = stripNullCharacters(payload);
	const hash = payloadHash(storable);

	const inserted = await db.query(
		`INSERT INTO jobs (payload_hash, raw_payload, raw_body)
		 VALUES ($1, $2::jsonb, $3)
		 ON CONFLICT (payload_hash) DO NOTHING
		 RETURNING *`,
		[hash, JSON.stringify(storable), rawBody]
	);

	if (inserted.rows.length > 0) {
		return { job: toJob(inserted.rows[0]), created: true };
	}

	const existing = await db.query(`SELECT * FROM jobs WHERE payload_hash = $1`, [hash]);
	return { job: toJob(existing.rows[0]), created: false };
};

export const getJob = async (id: string, db: Queryable = pool): Promise<Job | null> => {
	const { rows } = await db.query(`SELECT * FROM jobs WHERE id = $1`, [id]);
	return rows.length > 0 ? toJob(rows[0]) : null;
};

// A job whose owner died mid-pipeline is stuck in pending/processing and would
// otherwise be unreachable (/retry only looks at failed, and a redelivery is
// answered "already ingested"). Rows quiet this long become claimable again;
// a double run is still safe because the unique indexes reject duplicates.
const STALE_CLAIM_SECONDS = 300;

/**
 * Atomically takes ownership of a job and increments the attempt counter.
 * Returns null if another worker got there first. The conditional UPDATE is
 * already a compare-and-swap under READ COMMITTED, so no explicit lock needed.
 */
export const claimJob = async (
	id: string,
	allowedStatuses: JobStatus[],
	db: Queryable = pool
): Promise<Job | null> => {
	const { rows } = await db.query(
		`UPDATE jobs
		    SET status = 'processing',
		        attempts = attempts + 1,
		        updated_at = now()
		  WHERE id = $1
		    AND (
		          status = ANY($2::text[])
		          OR (status IN ('pending', 'processing')
		              AND updated_at < now() - ($3 || ' seconds')::interval)
		    )
		 RETURNING *`,
		[id, allowedStatuses, STALE_CLAIM_SECONDS]
	);
	return rows.length > 0 ? toJob(rows[0]) : null;
};

// Outright failures, plus jobs abandoned mid-flight by a dead process.
export const listRetryableJobs = async (limit: number, db: Queryable = pool): Promise<Job[]> => {
	const { rows } = await db.query(
		`SELECT * FROM jobs
		  WHERE status = 'failed'
		     OR (status IN ('pending', 'processing')
		         AND updated_at < now() - ($2 || ' seconds')::interval)
		  ORDER BY created_at ASC
		  LIMIT $1`,
		[limit, STALE_CLAIM_SECONDS]
	);
	return rows.map(toJob);
};

export const updateJobState = async (
	id: string,
	state: { status: JobStatus; currentStep: JobStage; sessionId?: string },
	db: Queryable = pool
): Promise<void> => {
	await db.query(
		`UPDATE jobs
		    SET status = $2,
		        current_step = $3,
		        session_id = COALESCE($4, session_id),
		        updated_at = now()
		  WHERE id = $1`,
		[id, state.status, state.currentStep, state.sessionId ?? null]
	);
};

// On success the row carries the step's intermediate result for later retries.
// ON CONFLICT targets the partial unique index: at most one success per step.
export const recordStep = async (
	jobId: string,
	step: PipelineStep,
	status: "succeeded" | "failed",
	attempt: number,
	output: unknown,
	db: Queryable = pool
): Promise<void> => {
	await db.query(
		`INSERT INTO job_steps (job_id, step, status, attempt, output)
		 VALUES ($1, $2, $3, $4, $5::jsonb)
		 ON CONFLICT (job_id, step) WHERE status = 'succeeded' DO NOTHING`,
		[jobId, step, status, attempt, output === undefined ? null : JSON.stringify(output)]
	);
};

/** The completed steps of a job, with their stored intermediate results. */
export const getCompletedSteps = async (
	jobId: string,
	db: Queryable = pool
): Promise<Map<PipelineStep, unknown>> => {
	const { rows } = await db.query(
		`SELECT step, output FROM job_steps WHERE job_id = $1 AND status = 'succeeded'`,
		[jobId]
	);
	return new Map(rows.map((row) => [row.step as PipelineStep, row.output]));
};

export const recordError = async (
	jobId: string,
	step: string,
	attempt: number,
	code: string,
	message: string,
	details: unknown,
	db: Queryable = pool
): Promise<void> => {
	await db.query(
		`INSERT INTO job_errors (job_id, step, attempt, code, message, details)
		 VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
		[jobId, step, attempt, code, message, details === undefined ? null : JSON.stringify(details)]
	);
};

export const getJobErrors = async (jobId: string, db: Queryable = pool): Promise<JobError[]> => {
	const { rows } = await db.query(
		`SELECT step, attempt, code, message, details, created_at
		   FROM job_errors WHERE job_id = $1 ORDER BY created_at ASC`,
		[jobId]
	);
	return rows.map((row) => ({
		step: row.step,
		attempt: row.attempt,
		code: row.code,
		message: row.message,
		details: row.details,
		createdAt: row.created_at,
	}));
};
