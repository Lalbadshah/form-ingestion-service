import { Pool, PoolClient, types } from "pg";
import { config } from "../config";

// DATE parses to a local-time JS Date by default, which can shift a date of
// birth across a day boundary. Hand back the literal 'YYYY-MM-DD' instead.
types.setTypeParser(types.builtins.DATE, (value) => value);

// Repository functions take this rather than the pool, so the same function
// works standalone or enlisted in a caller's transaction.
export type Queryable = Pool | PoolClient;

export const pool = new Pool({ connectionString: config.databaseUrl });

export const withTransaction = async <T>(fn: (tx: PoolClient) => Promise<T>): Promise<T> => {
	const client = await pool.connect();
	try {
		await client.query("BEGIN");
		const result = await fn(client);
		await client.query("COMMIT");
		return result;
	} catch (error) {
		await client.query("ROLLBACK");
		throw error;
	} finally {
		client.release();
	}
};

export const closePool = async (): Promise<void> => {
	await pool.end();
};
