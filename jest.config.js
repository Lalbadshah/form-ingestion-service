/** @type {import('ts-jest').JestConfigWithTsJest} */
module.exports = {
	preset: "ts-jest",
	testEnvironment: "node",
	globalSetup: "<rootDir>/tests/global-setup.ts",
	// Ignore compiled test copies in dist/; the integration tests share one
	// database, so no parallel workers.
	testPathIgnorePatterns: ["/node_modules/", "/dist/"],
	maxWorkers: 1,
	testTimeout: 20000,
};
