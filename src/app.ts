import express, { NextFunction, Request, Response } from "express";
import { createRouter, RouterDeps } from "./routes";

export const createApp = (deps: RouterDeps = {}) => {
	const app = express();

	app.use(
		express.json({
			// Keeps the bytes as received for jobs.raw_body. The hook only runs
			// when body-parser handles the request, so rawBody being set also
			// proves req.body came from a real JSON body.
			verify: (req, _res, buf) => {
				(req as Request & { rawBody?: string }).rawBody = buf.toString("utf8");
			},
		})
	);

	app.get("/health", (_req: Request, res: Response) => res.json({ ok: true }));

	app.use(createRouter(deps));

	// A body we cannot parse never reaches a route handler; it is answered here.
	app.use((error: Error & { status?: number; type?: string }, _req: Request, res: Response, next: NextFunction) => {
		if (res.headersSent) {
			return next(error);
		}

		// body-parser already classified its own failures (400/413/415) — pass
		// that through rather than reporting a caller's bad request as a 500.
		if (typeof error.status === "number" && error.status >= 400 && error.status < 500) {
			return res.status(error.status).json({
				error: error.type === "entity.parse.failed" ? "malformed JSON body" : error.message,
			});
		}

		console.error("unhandled error:", error);
		return res.status(500).json({ error: "internal server error" });
	});

	return app;
};

export default createApp();
