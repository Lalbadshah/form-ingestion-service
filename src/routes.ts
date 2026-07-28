import { NextFunction, Request, RequestHandler, Response, Router } from "express";
import { drainOutbox } from "./outbox/worker";
import { PipelineDeps, PipelineOutcome, runPipeline } from "./pipeline/run";
import { Emailer, Geocoder, realEmailer, realGeocoder } from "./providers/ports";
import { claimFormsForBot } from "./repositories/forms";
import * as jobs from "./repositories/jobs";

export type RouterDeps = {
	geocode?: Geocoder;
	sendEmail?: Emailer;
	sleep?: (ms: number) => Promise<void>;
	random?: () => number;
};

// Express 4 does not await handlers: without this, a rejected promise takes
// the process down instead of returning a 500.
const wrap =
	(handler: (req: Request, res: Response) => Promise<unknown>): RequestHandler =>
	(req: Request, res: Response, next: NextFunction) => {
		Promise.resolve(handler(req, res)).catch(next);
	};

const isPlainObject = (value: unknown): boolean =>
	value !== null && typeof value === "object" && !Array.isArray(value);

const asInt = (value: unknown, fallback: number): number => {
	const parsed = Number(value);
	return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};

const outcomeBody = (outcome: PipelineOutcome) =>
	outcome.status === "completed"
		? { jobId: outcome.jobId, status: outcome.status, formId: outcome.formId, duplicate: outcome.duplicate }
		: {
				jobId: outcome.jobId,
				status: outcome.status,
				failedStep: outcome.step,
				error: { code: outcome.code, message: outcome.message, details: outcome.details },
		  };

export const createRouter = (deps: RouterDeps = {}): Router => {
	const router = Router();
	const pipelineDeps: PipelineDeps = {
		geocode: deps.geocode ?? realGeocoder,
		sleep: deps.sleep,
		random: deps.random,
	};
	const sendEmail = deps.sendEmail ?? realEmailer;

	/**
	 * POST /ingest — store the raw payload first, then process it.
	 * A pipeline failure still returns 202: we have custody of the form, the
	 * error is recorded, and /retry can replay it once a fix ships.
	 */
	router.post("/ingest", wrap(async (req: Request, res: Response) => {
		// body-parser leaves req.body as {} when it declines a request (wrong
		// Content-Type) or the body is empty. Storing that would dedupe every
		// such request onto one poisoned job, so reject anything the JSON
		// parser never actually handled.
		const rawBody = (req as Request & { rawBody?: string }).rawBody;
		if (rawBody === undefined) {
			return res.status(415).json({ error: "Content-Type must be application/json" });
		}

		if (rawBody.trim() === "") {
			return res.status(400).json({ error: "request body is empty" });
		}

		if (!isPlainObject(req.body)) {
			return res.status(400).json({ error: "request body must be a JSON object" });
		}

		const { job, created } = await jobs.createOrFindJob(req.body, rawBody);

		if (!created) {
			// Redelivery: report the original job rather than run a second pipeline.
			return res.status(200).json({
				jobId: job.id,
				status: job.status,
				duplicate: true,
				message: "form already ingested",
			});
		}

		const claimed = await jobs.claimJob(job.id, ["pending"]);
		if (!claimed) {
			return res.status(202).json({ jobId: job.id, status: job.status, message: "already being processed" });
		}

		const outcome = await runPipeline(claimed, pipelineDeps);
		return res.status(202).json(outcomeBody(outcome));
	}));

	// Replay one failed job / the whole backlog, resuming from the last
	// successful step.
	router.post("/retry/:jobId", wrap(async (req: Request, res: Response) => {
		const job = await jobs.getJob(String(req.params.jobId));
		if (!job) {
			return res.status(404).json({ error: "job not found" });
		}

		const claimed = await jobs.claimJob(job.id, ["failed"]);
		if (!claimed) {
			return res.status(409).json({
				jobId: job.id,
				status: job.status,
				error: "job is not in a retryable state",
			});
		}

		const outcome = await runPipeline(claimed, pipelineDeps);
		return res.status(200).json(outcomeBody(outcome));
	}));

	router.post("/retry", wrap(async (req: Request, res: Response) => {
		const limit = asInt(req.query.limit, 25);
		const failed = await jobs.listRetryableJobs(limit);

		const outcomes: PipelineOutcome[] = [];
		for (const job of failed) {
			const claimed = await jobs.claimJob(job.id, ["failed"]);
			if (claimed) {
				outcomes.push(await runPipeline(claimed, pipelineDeps));
			}
		}

		return res.status(200).json({
			attempted: outcomes.length,
			completed: outcomes.filter((o) => o.status === "completed").length,
			failed: outcomes.filter((o) => o.status === "failed").length,
			results: outcomes.map(outcomeBody),
		});
	}));

	/** Inspection endpoint — the audit trail for a single form. */
	router.get("/jobs/:jobId", wrap(async (req: Request, res: Response) => {
		const job = await jobs.getJob(String(req.params.jobId));
		if (!job) {
			return res.status(404).json({ error: "job not found" });
		}

		const [steps, errors] = await Promise.all([
			jobs.getCompletedSteps(job.id),
			jobs.getJobErrors(job.id),
		]);

		return res.json({
			id: job.id,
			status: job.status,
			currentStep: job.currentStep,
			attempts: job.attempts,
			sessionId: job.sessionId,
			completedSteps: [...steps.keys()],
			errors,
			rawPayload: job.rawPayload,
		});
	}));

	// FORM-BOT handoff: claims forms rather than listing them, so each form is
	// returned to exactly one caller, ever.
	router.get("/forms/ready", wrap(async (req: Request, res: Response) => {
		const limit = asInt(req.query.limit, 50);
		const forms = await claimFormsForBot(limit);
		return res.json({ count: forms.length, forms });
	}));

	// Operational handle on the same drain the worker runs. Safe alongside the
	// worker: rows are leased with SKIP LOCKED, so racing cannot double-send.
	router.post("/outbox/drain", wrap(async (_req: Request, res: Response) => {
		const result = await drainOutbox(sendEmail);
		return res.json(result);
	}));

	return router;
};
