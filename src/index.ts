import app from "./app";
import { config } from "./config";
import { startOutboxWorker } from "./outbox/worker";
import { realEmailer } from "./providers/ports";

const stopWorker = startOutboxWorker(realEmailer);

const server = app.listen(config.port, () => {
	console.log(`Server is running on http://localhost:${config.port}`);
	console.log(`Outbox worker polling every ${config.outbox.pollMs}ms`);
});

const shutdown = (signal: string) => {
	console.log(`\n${signal} received, shutting down`);
	stopWorker();
	server.close(() => process.exit(0));
};

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
