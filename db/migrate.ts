import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "pg";
import { config } from "../src/config";

// Deliberately not a migration framework: at this size a single idempotent DDL
// file is easier to read than a chain of generated migrations.
const ensureDatabaseExists = async (url: string): Promise<void> => {
	const target = new URL(url);
	const databaseName = target.pathname.slice(1);

	const admin = new URL(url);
	admin.pathname = "/postgres";

	const client = new Client({ connectionString: admin.toString() });
	await client.connect();
	try {
		const { rowCount } = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [databaseName]);
		if (rowCount === 0) {
			// Database names cannot be parameterised, hence the quoted identifier.
			await client.query(`CREATE DATABASE "${databaseName.replace(/"/g, '""')}"`);
			console.log(`created database ${databaseName}`);
		}
	} finally {
		await client.end();
	}
};

export const migrate = async (url: string = config.databaseUrl): Promise<void> => {
	await ensureDatabaseExists(url);

	const sql = readFileSync(join(__dirname, "schema.sql"), "utf8");
	const client = new Client({ connectionString: url });
	await client.connect();
	try {
		await client.query(sql);
	} finally {
		await client.end();
	}
};

if (require.main === module) {
	migrate()
		.then(() => {
			console.log("schema applied");
			process.exit(0);
		})
		.catch((error) => {
			console.error("migration failed:", error);
			process.exit(1);
		});
}
