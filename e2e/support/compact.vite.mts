import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, mergeConfig } from '../../frontend/node_modules/vite/dist/node/index.js';
import frontendConfig from '../../frontend/vite.config';

const supportRoot = dirname(fileURLToPath(import.meta.url));
const compactPath = '/__playwright__/compact';
const compactModule = resolve(supportRoot, 'compact.tsx');
const intakeTarget = process.env.PLAYWRIGHT_INTAKE_PROXY_TARGET;
const workflowTarget = process.env.PLAYWRIGHT_WORKFLOW_PROXY_TARGET;
const cacheDir = resolve(supportRoot, '../.tmp', workflowTarget ? 'workflow-vite' : intakeTarget ? 'intake-vite' : 'vite');

export default defineConfig((environment) => mergeConfig(frontendConfig(environment), {
  cacheDir,
  resolve: { dedupe: ['react', 'react-dom'] },
  server: {
    fs: { allow: [resolve(supportRoot, '../../frontend'), compactModule, cacheDir] },
    proxy: { '^/api(?:/|$)': { target: workflowTarget || intakeTarget || 'http://127.0.0.1:4181', changeOrigin: true } },
  },
  plugins: [{
    name: 'playwright-compact-workspace',
    configureServer(server) {
      server.middlewares.use(async (request, response, next) => {
        if (request.url !== compactPath) {
          next();
          return;
        }
        const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1"><title>Compact workspace</title>
          </head><body><div id="root"></div>
          <script type="module" src="/@fs${compactModule}"></script></body></html>`;
        try {
          response.setHeader('Content-Type', 'text/html; charset=utf-8');
          response.end(await server.transformIndexHtml(compactPath, html));
        } catch (error) {
          next(error);
        }
      });
    },
  }],
}));
