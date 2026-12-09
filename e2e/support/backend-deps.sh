venv=.tmp/accounts-venv
mkdir -p .tmp
(
  flock 9
  if [ ! -x "$venv/bin/python" ] || [ ! -x "$venv/bin/pip" ]; then
    python3 -m venv "$venv"
  fi
  if [ ! -f "$venv/requirements.installed" ] || ! cmp -s ../backend/requirements.txt "$venv/requirements.installed"; then
    "$venv/bin/python" -m pip install --disable-pip-version-check --no-compile --cache-dir .tmp/pip-cache -r ../backend/requirements.txt
    cp ../backend/requirements.txt "$venv/requirements.installed"
  fi
) 9>.tmp/backend-deps.lock
