-- jobs       one row per accepted delivery: raw payload + lifecycle
-- job_steps  append-only step attempts, with each step's intermediate result
-- job_errors append-only error log
-- forms      the transformed, FORM-BOT-ready record
-- outbox     transactional outbox for the notification email

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- payload_hash is a SHA-256 over the canonicalised payload (keys sorted); its
-- UNIQUE constraint is what makes /ingest idempotent under concurrency.
-- raw_payload is stored BEFORE validation, so a form that fails any step can
-- always be replayed after a code fix.
CREATE TABLE IF NOT EXISTS jobs (
	id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	payload_hash  text        NOT NULL UNIQUE,
	raw_payload   jsonb       NOT NULL,
	raw_body      text        NOT NULL,
	status        text        NOT NULL DEFAULT 'pending'
	                          CHECK (status IN ('pending', 'processing', 'completed', 'failed')),
	current_step  text        NOT NULL DEFAULT 'received'
	                          CHECK (current_step IN ('received', 'validate', 'geocode', 'transform', 'persist', 'completed')),
	attempts      integer     NOT NULL DEFAULT 0,
	-- Denormalised for lookups; null until validation succeeds.
	session_id    text,
	created_at    timestamptz NOT NULL DEFAULT now(),
	updated_at    timestamptz NOT NULL DEFAULT now()
);

-- Partial index: the /retry scan stays proportional to the backlog, not the table.
CREATE INDEX IF NOT EXISTS jobs_retryable_idx
	ON jobs (created_at, updated_at) WHERE status IN ('failed', 'pending', 'processing');
CREATE INDEX IF NOT EXISTS jobs_session_id_idx ON jobs (session_id);

-- `output` holds the step's intermediate result; a retry reloads succeeded
-- steps and skips them. The partial unique index means a step can succeed at
-- most once per job, which is what makes resuming safe.
CREATE TABLE IF NOT EXISTS job_steps (
	id         bigserial PRIMARY KEY,
	job_id     uuid        NOT NULL REFERENCES jobs (id) ON DELETE CASCADE,
	step       text        NOT NULL CHECK (step IN ('validate', 'geocode', 'transform', 'persist')),
	status     text        NOT NULL CHECK (status IN ('succeeded', 'failed')),
	attempt    integer     NOT NULL,
	output     jsonb,
	created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS job_steps_job_id_idx ON job_steps (job_id);
CREATE UNIQUE INDEX IF NOT EXISTS job_steps_single_success_idx
	ON job_steps (job_id, step) WHERE status = 'succeeded';

CREATE TABLE IF NOT EXISTS job_errors (
	id         bigserial PRIMARY KEY,
	job_id     uuid        NOT NULL REFERENCES jobs (id) ON DELETE CASCADE,
	step       text        NOT NULL,
	attempt    integer     NOT NULL,
	code       text        NOT NULL,
	message    text        NOT NULL,
	details    jsonb,
	created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS job_errors_job_id_idx ON job_errors (job_id, created_at DESC);

-- "Never give the FORM-BOT the same form twice" is enforced here by
-- UNIQUE (session_id), not by application code — a check-then-insert loses
-- under concurrency, the constraint cannot.
CREATE TABLE IF NOT EXISTS forms (
	id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	job_id                uuid             NOT NULL REFERENCES jobs (id),
	session_id            text             NOT NULL UNIQUE,
	application_reference text             NOT NULL,
	first_name            text             NOT NULL,
	last_name             text             NOT NULL,
	email                 text             NOT NULL,
	gender                text             NOT NULL
	                                       CHECK (gender IN ('male', 'female', 'prefer-not-to-say')),
	date_of_birth         date             NOT NULL,
	phone_number          text,
	mobile_number         text             NOT NULL,
	address_line_1        text             NOT NULL,
	address_line_2        text             NOT NULL,
	address_line_3        text,
	postcode              text             NOT NULL,
	country               text             NOT NULL,
	longitude             double precision NOT NULL,
	latitude              double precision NOT NULL,
	delivered_to_bot_at   timestamptz,
	created_at            timestamptz      NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS forms_undelivered_idx
	ON forms (created_at) WHERE delivered_to_bot_at IS NULL;

-- Written in the SAME transaction as the form, drained by a worker: the email
-- survives a crash. The partial unique index caps it at one email per form.
CREATE TABLE IF NOT EXISTS outbox (
	id              bigserial PRIMARY KEY,
	job_id          uuid        NOT NULL REFERENCES jobs (id) ON DELETE CASCADE,
	form_id         uuid        REFERENCES forms (id) ON DELETE CASCADE,
	recipient       text        NOT NULL,
	sender          text        NOT NULL,
	subject         text        NOT NULL,
	body            text        NOT NULL,
	status          text        NOT NULL DEFAULT 'pending'
	                            CHECK (status IN ('pending', 'sent', 'failed')),
	attempts        integer     NOT NULL DEFAULT 0,
	next_attempt_at timestamptz NOT NULL DEFAULT now(),
	last_error      text,
	created_at      timestamptz NOT NULL DEFAULT now(),
	sent_at         timestamptz
);

CREATE UNIQUE INDEX IF NOT EXISTS outbox_one_per_form_idx
	ON outbox (form_id) WHERE form_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS outbox_due_idx
	ON outbox (next_attempt_at) WHERE status = 'pending';
