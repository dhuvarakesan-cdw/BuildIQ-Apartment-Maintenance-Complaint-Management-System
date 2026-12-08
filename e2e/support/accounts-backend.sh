set -eu
cd "$(dirname "$0")/.."
mkdir -p .tmp
if [ ! -x .tmp/accounts-venv/bin/python ]; then
  python3 -m venv .tmp/accounts-venv
fi
if [ ! -f .tmp/accounts-venv/requirements.installed ] || ! cmp -s ../backend/requirements.txt .tmp/accounts-venv/requirements.installed; then
  .tmp/accounts-venv/bin/python -m pip install --disable-pip-version-check --no-cache-dir -r ../backend/requirements.txt
  cp ../backend/requirements.txt .tmp/accounts-venv/requirements.installed
fi
export PYTHONDONTWRITEBYTECODE=1
export PYTHONPATH="$(pwd)/.."
export APP_DATABASE_PATH="$(pwd)/.tmp/accounts.sqlite3"
export APP_ATTACHMENT_ROOT="$(pwd)/.tmp/accounts-attachments"
export APP_IDENTITY_SIGNING_KEY="$(.tmp/accounts-venv/bin/python -c 'from secrets import token_urlsafe; print(token_urlsafe(48))')"
export APP_IDENTITY_PUBLIC_ORIGIN=https://127.0.0.1:4173
export APP_EMAIL_RELAY_URL=https://relay.playwright.invalid/submit
export APP_EMAIL_RELAY_TOKEN="$(.tmp/accounts-venv/bin/python -c 'from secrets import token_urlsafe; print(token_urlsafe(32))')"
if [ "${1:-}" = intake ]; then
  export APP_DATABASE_PATH="$(pwd)/.tmp/intake.sqlite3"
  export APP_ATTACHMENT_ROOT="$(pwd)/.tmp/intake-attachments"
  export APP_IDENTITY_PUBLIC_ORIGIN=https://127.0.0.1:4174
  export APP_ENVIRONMENT=test
  exec .tmp/accounts-venv/bin/python -m uvicorn intake_backend:app --app-dir support --host 127.0.0.1 --port 4183
fi
exec .tmp/accounts-venv/bin/python -m uvicorn accounts_backend:app --app-dir support --host 127.0.0.1 --port 4181
