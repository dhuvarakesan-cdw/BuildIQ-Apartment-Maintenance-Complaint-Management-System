set -eu
cd "$(dirname "$0")/.."
. support/backend-deps.sh
export PYTHONDONTWRITEBYTECODE=1
export PYTHONPATH="$(pwd)/../backend"
export APP_ENVIRONMENT=test
export APP_DATABASE_PATH="$(pwd)/.tmp/dashboard.sqlite3"
export APP_ATTACHMENT_ROOT="$(pwd)/.tmp/dashboard-attachments"
export APP_IDENTITY_SIGNING_KEY="$("$venv/bin/python" -c 'from secrets import token_urlsafe; print(token_urlsafe(48))')"
export APP_IDENTITY_PUBLIC_ORIGIN=https://127.0.0.1:4177
exec "$venv/bin/python" -m uvicorn dashboard_backend:app --app-dir support --host 127.0.0.1 --port 4187
