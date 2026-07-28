# Form ingestion service

Ingests registration forms from an unreliable third party, transforms them, and
makes them available to the FORM-BOT. The original brief is in [TASK.md](./TASK.md).

## Running it

```bash
npm install
cp .env.example .env
npm run db:up      # Postgres 16 in Docker, on host port 55432
npm run migrate    # creates the database and applies db/schema.sql
npm run dev        # http://localhost:3000
npm test           # 62 tests
```

The test suite needs the database up; it creates and migrates `forms_test`
itself on first run.

## The idea

Everything follows from one decision: **the raw payload is persisted before it
is inspected**. The third party is expected to send broken data, so nothing in
the pipeline is allowed to be the reason a form is lost — validation, geocoding
and transformation all happen to a form that is already safely on disk.

```
POST /ingest
  │
  ├─ hash the payload ──► already seen? ──► return the original job (200)
  │
  ├─ INSERT jobs (raw_payload)          ◄── the form is now durable
  │
  ├─ validate    ─┐
  ├─ geocode      ├─ each step records its result in job_steps
  ├─ transform    │  each failure records a row in job_errors
  └─ persist     ─┘  and parks the job as `failed`
        │
        └─ one transaction: forms + outbox
                             │       │
                             │       └─ worker drains ──► email to happyforms@bots.com
                             │
                             └─ FORM-BOT polls GET /forms/ready ──► each form claimed once
```

A parked job is not a dead end: `POST /retry` replays it, resuming from the
last step that succeeded, so a job that failed at `transform` reuses the
coordinates it already paid a network call for.

## Schema

Five tables, in [`db/schema.sql`](./db/schema.sql):

| Table | Purpose |
|---|---|
| `jobs` | One row per accepted delivery: raw payload + lifecycle. `payload_hash` UNIQUE makes `/ingest` idempotent. |
| `job_steps` | Append-only step attempts and their intermediate results. A partial unique index allows at most one success per step, which makes resuming safe. |
| `job_errors` | Append-only error log across all attempts. |
| `forms` | The FORM-BOT-ready record, mirroring `transformed_schema.ts`. `session_id` UNIQUE. |
| `outbox` | Transactional outbox for the notification email, written in the same transaction as the form. |

## How the hard requirements are met

**Duplicate deliveries** are caught at two layers. Byte level: `payload_hash`
is a SHA-256 over the payload with keys sorted, so a reordered redelivery still
collides, and the UNIQUE constraint (not a prior SELECT) decides the race.
Business level: a redelivery with a corrected field has different bytes, but
`forms.session_id` UNIQUE catches it and the second notification is skipped.

**Never the same form twice.** On top of the layers above, `GET /forms/ready`
is a claim, not a read: it selects and stamps `delivered_to_bot_at` in one
statement, so a form is handed out at most once even with several bots polling.

**Guaranteed email.** Retrying an HTTP call inside the request is not a
guarantee — the process can die between saving the form and sending the mail.
The outbox row is written in the same transaction as the form, and a worker
drains it with backoff persisted in the database, so a restart loses nothing.
Delivery is at-least-once, the right way round for a notification.

**Schema changes and recovery.** Unknown fields are kept, so a provider
addition cannot break ingestion. Anything that cannot be processed is parked
with the raw payload intact and a precise error; ship the fix, call `/retry`,
and the backlog drains. Jobs abandoned by a crashed process (stuck in
`processing`) become claimable again after five minutes of silence — and a
double run is still safe, because the unique indexes reject any duplicate.

## API

| Endpoint | Behaviour |
|---|---|
| `POST /ingest` | `202` with the pipeline outcome; `200` if this exact payload was seen before; `400`/`415` only for a body we could not read at all. |
| `POST /retry/:jobId` | Replays one parked job from its last successful step. `409` if not retryable. |
| `POST /retry` | Replays the whole backlog, oldest first. |
| `GET /jobs/:jobId` | Audit trail: status, attempts, completed steps, errors, raw payload. |
| `GET /forms/ready` | Claims FORM-BOT-ready forms; calling twice returns disjoint sets. |
| `POST /outbox/drain` | Drains the notification outbox on demand (same code the worker runs). |

A form that fails validation still returns `202`: it is on disk, the error is
recorded, and `/retry` can replay it — answering `4xx` would tell the provider
we discarded it. The only rejections are requests we could not read at all,
where there is nothing meaningful to store (malformed JSON, empty body, or a
Content-Type the JSON parser declines — accepting the latter would store `{}`
as the body and dedupe every such request onto one poisoned job).

## Decisions worth flagging

- **Postgres.** Transactions make the outbox possible, and unique constraints —
  not application code — enforce "never twice". Raw payloads still live in `jsonb`.
- **Structural validation only.** No format policing on phones or postcodes:
  the supplied examples contain an 11-digit mobile and a `phone_number` of
  `"0001"`, and a tidy regex would reject real forms. The agreed schema says
  `string`, so the check is `string`.
- **Middle names are kept.** `"Andy James Smith-Jones"` → `"Andy James"` /
  `"Smith-Jones"`. A single-token name fails loudly rather than being guessed at.
- **Strict `YYYY-MM-DD` dates.** Anything else `new Date()` can parse silently
  shifts or reorders the day depending on server timezone and locale, and a
  wrong date of birth is worse than a parked form. A `pg` type parser also
  returns dates as literal strings rather than local-time `Date`s.
- **The zod schema is bound to the agreed type at compile time**, so schema
  drift (e.g. a new gender) fails `tsc` in the file that needs changing.
- **NUL characters are scrubbed** before storage: legal JSON, but `jsonb`
  rejects them, and the insert throwing would lose the form entirely.
- **Providers sit behind ports** so tests can inject deterministic failures;
  the supplied mock files are untouched.

## Tests

62 tests: units with no I/O, plus integration tests against real Postgres that
cover what would actually hurt — concurrent delivery of the same form,
reordered-key and corrected-field redeliveries, retries that resume without
re-calling the geocoder, an email surviving repeated send failures, recovery of
a job abandoned by a crash, and simultaneous `/forms/ready` polls receiving
disjoint sets. The concurrency tests race real requests; sequential versions
would pass against implementations with no locking at all.

## Known limitations

- `/retry` is synchronous; beyond a few hundred parked jobs it wants to be a worker.
- The outbox gives up after `OUTBOX_MAX_ATTEMPTS` and keeps the row as `failed`;
  re-queueing after a long provider outage is manual.
- Abandoned jobs are reclaimed on a fixed five-minute staleness window rather
  than a real lease or heartbeat.
- The outbox worker is in-process (safe to run several, but no leader election).
- No auth or rate limiting on any endpoint.
- `db/schema.sql` is a single idempotent file, not a migration chain.

## AI usage

I first mapped out the entire problem on pen and paper and worked out the
patterns, approaches and implementation I wanted. I then wrote a very detailed
prompt describing how I wanted each step handled and to what level of
complexity, giving the exact patterns to follow for locking, claims,
deduplication, hashing and job recovery. Based on that, the AI produced the
implementation, and I then asked it to write a set of tests.

I used the CLI to do manual testing myself, then told it to add some specific
race-condition-based checks and tests, and it made some updates relating to
that.

Finally, I used a dedicated separate instance to review the work and the
patterns and find any issues and bugs. It did end up finding some issues and
optimizations — specifically around how things were being hashed, and how the
data was being stored in Postgres for jsonb data, which cannot store NUL
(`U+0000`) characters. That was flagged and fixed using the AI.

I also used the AI to make an Excalidraw diagram of the design — the claim,
locking and deduplication mechanisms and the database schema — which I used
while preparing the walkthrough video.
