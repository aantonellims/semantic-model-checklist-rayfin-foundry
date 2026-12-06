// Builds the app for the local end-to-end rig (scripts/e2e.mjs): the same sources as the deployed app, except for the two modules that sign the person in
// (see e2e/stubs). Not used by `rayfin up`; the production build is vite.config.ts.

import react from '@vitejs/plugin-react-swc';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig, type Plugin } from 'vite';

import { resolve } from 'path';
import { buildStamp } from './build-stamp';

const frontend = import.meta.dirname;
const source = resolve(frontend, 'src');
const normal = (file: string) => resolve(file).replaceAll('\\', '/');

const replaced = new Map([
  [normal(resolve(source, 'auth.ts')), normal(resolve(frontend, 'e2e', 'stubs', 'auth.ts'))],
  [normal(resolve(source, 'services', 'rayfin-auth.service.ts')), normal(resolve(frontend, 'e2e', 'stubs', 'rayfin-auth.service.ts'))],
]);

// Whatever way a module is imported (`@/auth`, `./auth`, `../auth`), what it resolves to decides.
const signInStubs = (): Plugin => ({
  name: 'e2e-sign-in-stubs',
  enforce: 'pre',
  async resolveId(request, importer, options) {
    const resolved = await this.resolve(request, importer, { ...options, skipSelf: true });
    return (resolved && replaced.get(normal(resolved.id))) || null;
  },
});

export default defineConfig({
  root: frontend,
  // The version line of the header, as in the deployed build (vite.config.ts): the page cannot render without it.
  define: { __APP_BUILD__: JSON.stringify(buildStamp(frontend)) },
  // None of the VITE_* values of a deployment: the page reads /rayfin.config.json, which the rig serves.
  envDir: resolve(frontend, 'e2e'),
  plugins: [signInStubs(), react(), tailwindcss()],
  resolve: {
    alias: { '@': source },
    dedupe: ['react', 'react-dom'],
  },
  build: {
    outDir: process.env.E2E_FRONTEND_OUT || resolve(frontend, '..', '..', '..', '.e2e', 'frontend'),
    emptyOutDir: true,
    commonjsOptions: { include: [/node_modules/] },
  },
});
