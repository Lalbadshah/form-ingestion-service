import { migrate } from "../db/migrate";

const TEST_DATABASE_URL =
	process.env.TEST_DATABASE_URL ?? "postgres://forms:forms@localhost:55432/forms_test";

/**
 * Creates the test database if needed and applies the schema once, before any
 * suite runs. Tests then truncate between cases rather than re-migrating.
 */
export default async (): Promise<void> => {
	process.env.NODE_ENV = "test";
	process.env.TEST_DATABASE_URL = TEST_DATABASE_URL;
	await migrate(TEST_DATABASE_URL);
};
