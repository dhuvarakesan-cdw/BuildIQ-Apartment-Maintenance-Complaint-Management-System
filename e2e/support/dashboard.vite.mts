import { fileURLToPath } from 'node:url';
import { defineConfig, mergeConfig } from '../../frontend/node_modules/vite/dist/node/index.js';
import frontendConfig from '../../frontend/vite.config';

const cacheDir = fileURLToPath(new URL('../.tmp/dashboard-vite', import.meta.url));
const frontendRoot = fileURLToPath(new URL('../../frontend', import.meta.url));

export default defineConfig((environment) => mergeConfig(frontendConfig(environment), {
  cacheDir,
  server: { fs: { allow: [frontendRoot, cacheDir] } },
}));
