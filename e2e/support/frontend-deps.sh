set -eu
if [ ! -x node_modules/.bin/vite ]; then
  npm ci --cache ../e2e/.tmp/npm-cache
fi
