# Deployment and Recovery Runbook

## Readiness and isolation

Run one Compose project on one Linux host per deployed environment. Keep local,
test, staging and production storage, project names, settings, host access and
service identities separate. Use only synthetic or agency-approved data outside
production. Set `APP_STORAGE_ROOT` to an absolute private directory on
agency-managed encrypted storage; create its `db` and `attachments` directories
before launching and give container UID/GID `10001:10001` exclusive application
write access. Do not share those paths with another project. SQLite requires a
local filesystem with working locks. The scheduler and migration container mount
only SQLite; web mounts neither store. Application identities are separate from
backup transport, key administration and recovery operator identities. Add JWT
and relay credentials only to the API service, via agency-managed secret
injection and external key custody. Never include credentials in source, image
layers, manifests or logs.

The Compose web port binds to host loopback. Put the approved HTTPS ingress on
that host, terminate TLS with agency-managed certificates, restrict direct host
access and route only to the web port. The web service proxies `/api` internally;
SQLite, attachments, and the API port are not published. Confirm privacy-safe
logging at ingress as well. Agency operators select and operate at-rest encryption
for SQLite, attachments, staging areas and backups, separately from key custody.
Do not put live records on the service before the approvals below.

## Private complaint attachments

- `POST /api/v1/complaints` still accepts the JSON intake command. For an
  intake with attachments, send `multipart/form-data` with the same command
  encoded as JSON in the `payload` text part, `purpose=complaint_intake`, and
  one `files` part per file. A rejected part returns a field error (the index
  in `body.files` is zero-based). No complaint, attachment, or retry record is
  committed on rejection; correct or remove the rejected file and resubmit.
- Retain the `Idempotency-Key` across uncertain intake retries. To replay a
  committed submission, send the same normalized command and ordered file
  intent: purpose, normalized filenames, detected types, and exact bytes.
  Changed, reordered, or omitted files return `409` for a committed key. Use
  a new key only for a distinct submission. Successful replay returns `200`
  with the original reference and currently available authorized metadata.
- `POST /api/v1/complaints/{id}/attachments` takes the same `purpose` and
  `files` parts without `payload`. It is not idempotent: after an uncertain
  response, refresh complaint detail before adding files again. Download via
  `GET /api/v1/attachments/{id}` with a live bearer session; metadata and
  downloads are scoped to the complaint and attachment visibility. Downloads
  are not displayed inline. Staff evidence upload and sharing are not enabled.
- Local, test, and staging defaults are provisional: JPEG, PNG, and WebP only
  (no PDF), 5 MiB per file, and four files per complaint. Set
  `APP_ATTACHMENTS_ALLOWED_FORMATS` as a JSON array,
  `APP_ATTACHMENTS_MAX_FILE_BYTES`, and `APP_ATTACHMENTS_MAX_FILES` as approved.
  The API caps file payload per request at 32 MiB plus multipart overhead;
  configure ingress body, timeout, and concurrency limits accordingly.
  Decoding is not malware detection. In production set `APP_ENVIRONMENT` to
  `production` and explicitly supply these limits and
  `APP_ATTACHMENTS_ORPHAN_GRACE_SECONDS`. Set
  `APP_ATTACHMENTS_NO_SCAN_APPROVED=true` only after agency authorization
  under ARC-OQ-008. Do not deploy this design if scanning is required.
- On API startup, reconciliation removes only service-named unreferenced files
  and stages older than the configured grace period (24 hours locally).
  Missing, truncated, and nonregular catalog files are hidden from metadata
  and downloads. The catalog is retained for recovery and the API logs only an
  aggregate count. If the count is nonzero, pause writers and investigate or
  restore bytes from a verified set; do not delete catalog rows to make
  backups pass. Restore the catalog and its volume together on rollback.

## Identity bootstrap and relay

- Supply `APP_IDENTITY_SIGNING_KEY` with at least 32 bytes of independently
  generated secret material. Share it only among API workers in one environment.
  Health and migrations work without it; sign-in and bootstrap do not. Replacing
  it invalidates existing bearer tokens; do not reuse retired keys.
- Supply the HTTPS browser origin as `APP_IDENTITY_PUBLIC_ORIGIN` and the
  approved HTTPS relay endpoint and bearer credential as `APP_EMAIL_RELAY_URL`
  and `APP_EMAIL_RELAY_TOKEN`. Inject these settings into the API service via the
  environment's private deployment configuration. Do not put them in an image
  or the shared Compose manifest. Local operator shells can use the same settings.
- After migration, run `python -m api.bootstrap_identity` from `backend/` on a
  trusted interactive terminal, or run it in an API container with the same
  private database and signing configuration. It prompts for the first admin's
  credentials, works only on an empty account table, and records the action in
  the restricted audit. There is no default account or public bootstrap route.
- Passwords are 15–128 characters. `APP_IDENTITY_SESSION_SECONDS`,
  `APP_IDENTITY_ACTIVATION_SECONDS`, and `APP_IDENTITY_RECOVERY_SECONDS` default
  to 8 hours, 24 hours, and 30 minutes. Configure approved rate limits for
  sign-in and recovery at ingress before enabling external access, and do not
  log request bodies, authorization headers, or link tokens.
- The relay accepts `recipient`, `template` (`activation` or `password_reset`)
  and `link` as JSON in an HTTPS POST. A 2xx response confirms handoff only.
  There are no automatic retries; after failure or expiry reissue the invitation
  as an admin, or repeat recovery for a new link. Reissue supersedes the previous
  link. The browser reads the token from the URL fragment and submits it in the
  corresponding API command, not in a URL query. Staging relay verification and
  agency approval are required before processing real accounts.
- Set a unit to `occupied` before verifying residents. Set the resident's
  `unit_id` to another occupied unit to move them, or to null to end their
  association. These operations invalidate that account's prior sessions and
  links, never another resident's. End remaining associations before marking a
  unit vacant or unavailable. For staff and admins, approval is required before
  inviting them. Activated accounts can be re-enabled only when eligible;
  changing an email requires a new invitation and successful redemption. The
  API does not expose staff directory fields to residents.
- Use the normal admin account and property workflows to enter verified
  cutover records. The admin-only `GET /api/v1/admin/property/audit` supports
  `target_id`, `limit`, and `offset` and shows committed changes. Unit list and
  detail reads include the full hierarchy; detail includes verified residents.

## Release and migration

Use an environment-specific file kept outside the repository for `APP_STORAGE_ROOT`,
`APP_RELEASE` (immutable release tag), `APP_WEB_PORT`, and
`APP_SCHEDULER_INTERVAL_SECONDS`. The commands below use an operator shell with
`PROJECT`, `SETTINGS` and `RELEASE` set to the project name, settings file and the
same approved release tag, respectively:

```sh
dc() { docker compose --project-name "$PROJECT" --env-file "$SETTINGS" "$@"; }
dc build api web
dc up -d --no-build
```

Keep one scheduler replica under Compose restart supervision. The migration
service must finish successfully before the API or scheduler can start. The API
checks the image schema and runs the existing idempotent bootstrap; the scheduler
also checks the schema and waits for healthy API startup. Job `1` checks for
overdue active complaints and expired response windows at startup and on every
tick. It reads up to 100 pending candidates per trigger per tick, oldest deadline
first, and rechecks each in its own serialized SQLite write. Busy or locked
transactions get two bounded retries after the SQLite busy timeout; a failed
batch is retried by subsequent ticks. After downtime, still-eligible records are
picked up from current state, not replayed from missed ticks.

The worker writes one inbox alert per overdue episode for currently authorized
administrators, and one review flag per expired resolution with its triggering
deadline. Resolving or rejecting a complaint, postponing its deadline out of
overdue, and ending a resolution retire the corresponding item from the inbox
without deleting the occurrence or read receipts. A reopened complaint whose
retained deadline has passed can begin a new overdue episode. An override that
leaves a complaint overdue does not send a reminder. Expiry never changes status
or automatically closes a complaint. Periodic reminders are not enabled pending
OQ-006/ARC-OQ-006 approval. Retain a pre-upgrade backup: downgrading past this
schema is blocked once scheduled occurrence history exists.

For upgrades, close ingress, stop and drain `web`, `scheduler` and `api`, and stop
every other SQLite or attachment writer. Record and verify a pre-release recovery
set for any schema or file-layout change. Remove the exited migration container
(`dc rm -f migrate`) before deploying the coordinated release. Do not start mixed
image versions against the same state or run migrations while writers are active.
Confirm migration completion, healthy `/api/health`, signed-out `/`, scheduler
heartbeat and applicable feature checks before opening ingress. Roll back images
only if the previous release can use the current schema and file layout. Otherwise
keep writes paused, assess the changes and data loss since the verified snapshot,
obtain agency approval, and restore both stores with the compatible release.
Never use an in-place restore or deploy only one store from a recovery set.

## Snapshot and off-host handoff

Pause all SQLite and attachment writers before capture: close ingress, run
`dc stop web scheduler api`, confirm no operator scripts, migrations, or other
writers are active, and keep the pause until local backup completes. The CLI flag
attests to the pause; it cannot stop or discover external writers. Take the set
with the deployed release image. `STAGING` is an existing private, encrypted
directory writable by UID/GID `10001:10001`; `SET_ID` names a fresh child:

```sh
dc run --rm --no-deps -v "$STAGING:/recovery" api \
  python -m api.operations backup --writers-stopped --release "$RELEASE" \
  "/recovery/$SET_ID"
```

The set holds `maintenance.sqlite3` from the SQLite backup API, `attachments/`
with only referenced files, and `manifest.json` with the capture time in UTC,
Alembic revision, layout version, release tag and SHA-256 inventory. Layout 1
uses `attachment.file_key` for relative private storage keys. The attachment
catalog stores opaque keys; unreferenced staging files are excluded from backups.
The tool checks SQLite integrity and foreign keys, reconciles references with
the manifest and actual files, and
refuses missing, modified, incompatible or symlinked data. A failed local capture
does not publish a set. Restart the writers after capture under the same release
unless proceeding directly to a coordinated deployment.

Transfer the entire validated set to the approved independent off-host store over
the approved authenticated, encrypted channel. Follow agency procedures for
authenticating the release and recovery manifest; hashes detect corruption, not
tampering by someone who can replace the manifest. Verify a retrieved copy using
the matching release image and `python -m api.operations verify --release
<release> <set-dir>`. Mark the set recoverable and advance backup freshness only
after remote verification. Log handoff outcome and capture time to the approved
monitoring destination, without paths, names or content. Keep previous valid sets
under the approved retention and disposal policy. Treat the manifest as restricted
data; do not log it or copy it into release evidence.

## Replacement-host restore and drill

Provision an isolated replacement Linux host with approved encryption, external
keys, ingress, service settings and the signed matching image release. Retrieve and
authenticate the approved recovery set into a private encrypted directory. Mount
it read-only and verify it with the matching image. Restore into a new child of an
existing encrypted, private `STATE_PARENT` directory. The operator must have
exclusive control of both roots; do not restore alongside active writers.

```sh
IMAGE="$PROJECT-backend:$RELEASE"
docker run --rm --network none --read-only \
  --mount "type=bind,src=$STAGING,dst=/recovery,readonly" "$IMAGE" \
  python -m api.operations verify --release "$RELEASE" "/recovery/$SET_ID"
docker run --rm --network none --read-only \
  --mount "type=bind,src=$STAGING,dst=/recovery,readonly" \
  --mount "type=bind,src=$STATE_PARENT,dst=/state" "$IMAGE" \
  python -m api.operations restore --release "$RELEASE" \
  "/recovery/$SET_ID" /state/restored
```

Restore verifies again, checks the copied byte hashes, then publishes both stores
together into the fresh root. Set `APP_STORAGE_ROOT` to `$STATE_PARENT/restored`,
which now contains `db/maintenance.sqlite3` and `attachments/`. Confirm ownership
and access, start the matching release, and verify migration state, HTTP health,
scheduler liveness, and a synthetic record/attachment round trip before reopening
ingress. Also demonstrate rejection of an incomplete set without creating a
destination. Preserve the previous state and last valid set until sign-off.

Rehearse with synthetic data on a separate replacement host and record UTC capture,
simulated loss and validated service-ready times. Measure RPO as loss time minus
the newest recovered data point (reconcile against known source writes); measure
RTO from declared loss until the restored service passes its checks and can reopen.
Record gaps, timings, release identity and operator sign-off. Compare against
agency-approved ARC-OQ-002 thresholds and repeat after changes; no assumed threshold
or local smoke run counts as a passing host-loss drill.

## Monitoring and release evidence

- Collect structured request latency/outcome/HTTP status, SQLite contention,
  scheduler tick and job results, and backup/verify/restore results. Correlation
  IDs are generated server-side; never trust caller-supplied identifiers. Do not
  export IP addresses, identities, bodies, headers, paths, SQL, exceptions, tokens
  or links. Keep restricted audit separate from operational telemetry.
- Monitor external availability, request latency/error rates, SQLite lock events,
  and freshness/failures of the last verified off-host capture. Track the age of
  the latest successful `scheduler_job` event for job `1` in the collector across
  restarts; a successful `scheduler_tick` alone does not establish job health.
  `previous_success_age_seconds` is local to the worker and null before its first
  success. `overdue_lag_seconds` and `response_lag_seconds` are the maximum
  deadline-to-write delays for each kind committed in a successful batch, null
  when none were written. These durations do not include any record or recipient
  identifiers. Investigate stale or failing jobs by checking supervisor status,
  schema readiness, SQLite contention, and backlog before restarting the worker.
  ARC-OQ-004 and ARC-OQ-006 own thresholds, routing, and measured timing targets.
- Under ARC-OQ-005, retain build, lint and test results, SBOMs, dependency and
  secret scan evidence for both applications and images. Block High/Critical
  findings unless the agency records a signed exception. Pin approved deployment
  images by digest in release records and verify provenance before use.
- Obtain ARC-OQ-001 architecture approval and signed agency accessibility,
  privacy, retention/disposition, hosting, encryption, and recovery evidence
  under OQ-002/ARC-OQ-002. Obtain agency acceptance of the no-malware-scan model
  (ARC-OQ-008). Do not process live data or claim release acceptance while required
  approvals, off-host verification or the replacement-host rehearsal are open.
