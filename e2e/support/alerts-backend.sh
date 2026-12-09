set -eu
cd "$(dirname "$0")/.."
. support/backend-deps.sh
export PYTHONPATH="$(pwd)/../backend"
export PYTHONDONTWRITEBYTECODE=1
export APP_ENVIRONMENT=test
export APP_DATABASE_PATH="$(pwd)/.tmp/alerts.sqlite3"
export APP_ATTACHMENT_ROOT="$(pwd)/.tmp/alerts-attachments"
export APP_IDENTITY_SIGNING_KEY="$("$venv/bin/python" -c 'from secrets import token_urlsafe; print(token_urlsafe(48))')"
export APP_IDENTITY_PUBLIC_ORIGIN=https://127.0.0.1:4176
exec "$venv/bin/python" support/alerts_backend.py serve
