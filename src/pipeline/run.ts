import { config } from "../config";
import { withTransaction } from "../db/pool";
import { IngestedFormSchema } from "../forms/schemas/ingested_schema";
import { TransformedFormSchema } from "../forms/schemas/transformed_schema";
import { transformForm } from "../forms/transform";
import { validateForm } from "../forms/validate";
import { retryHttp } from "../lib/retry";
import { Coordinates, EmailMessage, Geocoder } from "../providers/ports";
import { insertForm } from "../repositories/forms";
import { enqueueEmail } from "../repositories/outbox";
import * as jobs from "../repositories/jobs";

export type PipelineDeps = {
	geocode: Geocoder;
	sleep?: (ms: number) => Promise<void>;
	random?: () => number;
};

export type PipelineOutcome =
	| { status: "completed"; jobId: string; formId: string; duplicate: boolean }
	| { status: "failed"; jobId: string; step: jobs.PipelineStep; code: string; message: string; details?: unknown };

// jsonb has no Date type, so a record read back from job_steps carries an ISO
// string where the schema promises a Date.
const reviveTransformed = (raw: unknown): TransformedFormSchema => {
	const value = raw as Omit<TransformedFormSchema, "dateOfBirth"> & { dateOfBirth: string };
	return { ...value, dateOfBirth: new Date(value.dateOfBirth) };
};

const notificationFor = (form: TransformedFormSchema): EmailMessage => ({
	to: config.notify.to,
	from: config.notify.from,
	subject: `Form ingested: ${form.applicationReference}`,
	body: [
		`A registration form has been ingested and is ready for the FORM-BOT.`,
		``,
		`Application reference: ${form.applicationReference}`,
		`Session id:            ${form.sessionId}`,
		`Name:                  ${form.firstName} ${form.lastName}`,
		`Postcode:              ${form.postcode} (${form.latitude}, ${form.longitude})`,
	].join("\n"),
});

/**
 * Runs a job through validate → geocode → transform → persist. Each success is
 * recorded with its intermediate result, so a retry resumes where it stopped
 * instead of redoing work. The caller must have claimed the job already.
 */
export const runPipeline = async (job: jobs.Job, deps: PipelineDeps): Promise<PipelineOutcome> => {
	const attempt = job.attempts;

	// Tracks the live position so an unexpected throw is filed against the step
	// that threw; job.currentStep is only the claim-time snapshot.
	let stage: jobs.PipelineStep = "validate";

	const fail = async (
		step: jobs.PipelineStep,
		code: string,
		message: string,
		details?: unknown
	): Promise<PipelineOutcome> => {
		await jobs.recordStep(job.id, step, "failed", attempt, null);
		await jobs.recordError(job.id, step, attempt, code, message, details);
		await jobs.updateJobState(job.id, { status: "failed", currentStep: step });
		return { status: "failed", jobId: job.id, step, code, message, details };
	};

	try {
		const completed = await jobs.getCompletedSteps(job.id);

		// --- validate ------------------------------------------------------
		let form: IngestedFormSchema;
		if (completed.has("validate")) {
			form = completed.get("validate") as IngestedFormSchema;
		} else {
			await jobs.updateJobState(job.id, { status: "processing", currentStep: "validate" });
			const result = validateForm(job.rawPayload);
			if (!result.ok) {
				return fail(
					"validate",
					"SCHEMA_MISMATCH",
					"payload does not match the agreed ingestion schema",
					result.issues
				);
			}
			form = result.value;
			await jobs.recordStep(job.id, "validate", "succeeded", attempt, form);
			await jobs.updateJobState(job.id, {
				status: "processing",
				currentStep: "geocode",
				sessionId: form.session_id,
			});
		}

		// --- geocode -------------------------------------------------------
		let coordinates: Coordinates;
		if (completed.has("geocode")) {
			coordinates = completed.get("geocode") as Coordinates;
		} else {
			stage = "geocode";
			const result = await retryHttp(() => deps.geocode(form.address.postcode), {
				maxAttempts: config.geocode.maxAttempts,
				baseDelayMs: config.geocode.baseDelayMs,
				sleep: deps.sleep,
				random: deps.random,
			});
			if (!result.ok) {
				// The form is already durable: a downed geocoder parks it for /retry.
				return fail("geocode", "GEOCODING_UNAVAILABLE", result.message, {
					postcode: form.address.postcode,
					attempts: result.attempts,
					statusCode: result.statusCode,
				});
			}
			coordinates = result.value;
			await jobs.recordStep(job.id, "geocode", "succeeded", attempt, coordinates);
		}

		// --- transform -----------------------------------------------------
		let transformed: TransformedFormSchema;
		if (completed.has("transform")) {
			transformed = reviveTransformed(completed.get("transform"));
		} else {
			stage = "transform";
			await jobs.updateJobState(job.id, { status: "processing", currentStep: "transform" });
			const result = transformForm(form, coordinates);
			if (!result.ok) {
				return fail("transform", result.code, result.message);
			}
			transformed = result.value;
			await jobs.recordStep(job.id, "transform", "succeeded", attempt, transformed);
		}

		// --- persist -------------------------------------------------------
		// One transaction: form, notification, step record and job status commit
		// together or not at all — this is what makes the email guaranteed.
		stage = "persist";
		const { formId, created } = await withTransaction(async (tx) => {
			const { form: stored, created } = await insertForm(job.id, transformed, tx);
			if (created) {
				await enqueueEmail(job.id, stored.id, notificationFor(transformed), tx);
			}
			await jobs.recordStep(job.id, "persist", "succeeded", attempt, { formId: stored.id, duplicate: !created }, tx);
			await jobs.updateJobState(job.id, { status: "completed", currentStep: "completed" }, tx);
			return { formId: stored.id, created };
		});

		return { status: "completed", jobId: job.id, formId, duplicate: !created };
	} catch (error) {
		// Must not leave the job stuck in 'processing', or /retry would skip it.
		const message = error instanceof Error ? error.message : String(error);
		return fail(stage, "UNEXPECTED_ERROR", message);
	}
};
