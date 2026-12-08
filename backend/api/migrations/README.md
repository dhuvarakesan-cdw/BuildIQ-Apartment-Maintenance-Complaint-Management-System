# Backend setup and migrations

From the repository root, with Python 3.11 or later:

```bash
python -m venv backend/.venv
source backend/.venv/bin/activate
python -m pip install -r backend/requirements.txt
APP_OPENAPI_ENABLED=true python -m uvicorn backend.api.main:app --host 127.0.0.1 --port 8000
```

`GET /api/health` returns `{"status":"ok"}`. It is a liveness check, not a
database probe. `/openapi.json` and `/docs` are disabled by default. The
local preview command explicitly enables both.
Register feature routers on `api_v1` so their routes live under `/api/v1`.

| Environment variable | Local default |
| --- | --- |
| `APP_DATABASE_PATH` | `.local/db/maintenance.sqlite3` |
| `APP_ATTACHMENT_ROOT` | `.local/attachments` |
| `APP_OPENAPI_ENABLED` | `false` |
| `APP_ENVIRONMENT` | `local` |
| `APP_INTAKE_APPROVED_EMERGENCY_GUIDANCE` | Unset |

Set `APP_ENVIRONMENT=production` in the API process environment for
production deployments (including the API service environment in a Compose
deployment override). Startup then requires nonblank, agency-approved text in
`APP_INTAKE_APPROVED_EMERGENCY_GUIDANCE`. Do not supply placeholder guidance.

Defaults are relative to the repository, not the launch directory. Use
separate absolute paths on persistent storage for each deployed environment.
Restrict the attachment directory to the application account; never mount it
as static content. Tests pass separate temporary paths to `create_app`.

Startup applies Alembic revisions up to `head`; the first revision only
records a baseline in `alembic_version`. Add static, reversible revisions in
`versions/` with date-and-slug names and an explicit `down_revision`. Coordinate
schema changes with both the API and scheduler before deploying new writers.
The API does not run any scheduled work.

For maintenance, stop every API worker and scheduler process and pause any
automatic restarts. Back up the database and set `APP_DATABASE_PATH` to the
same SQLite file the services use. From the repository root, run:

```bash
python -m backend.api.migrate upgrade 20261208_baseline
python -m backend.api.migrate downgrade base
```

Use the revision ID you want to reach (`base` removes all applied revisions).
Keep the API and scheduler stopped while the database must stay downgraded.
API startup upgrades to the running checkout's `head`, so restore compatible
code and revisions before restarting after a rollback.

Use `Database.transaction(write=True)` for a mutation and pass the same
connection into domain, audit, and notification persistence functions. Do not
commit in those functions. An exception leaving the context rolls back all
writes. Keep network and file I/O outside the transaction; SQLite permits one
writer at a time. Use a scoped query and return the same `NotFound` error for
missing and out-of-scope records. Keep permission failures for visible actions
distinct from missing credentials and write conflicts.

Dependency bounds and draft API details are provisional pending ARC-OQ-005.
