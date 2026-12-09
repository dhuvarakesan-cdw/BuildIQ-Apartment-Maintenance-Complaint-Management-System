set -eu
mkdir -p ../e2e/.tmp
(
  flock 9
  if [ ! -x node_modules/.bin/vite ]; then
    npm ci --cache ../e2e/.tmp/npm-cache
  fi
) 9>../e2e/.tmp/frontend-deps.lock
