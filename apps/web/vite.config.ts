import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { genie } from 'genie-react/vite';
import stylex from '@stylexjs/unplugin';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { transform as transformCss } from 'lightningcss';
import type { Plugin, PluginOption } from 'vite';

// Vitest needs the Rollup variant: the Vite one starts a CSS timer that keeps Vitest from exiting.
const stylexPlugin = (process.env.VITEST ? stylex.rollup() : stylex.vite()) as PluginOption;
const TARGETS = ['chrome123', 'edge123', 'firefox120', 'safari17.5', 'ios17.5'];
// the same browsers for Lightning CSS: (major << 16) | (minor << 8)
const CSS_TARGETS = {
  chrome: 123 << 16,
  edge: 123 << 16,
  firefox: 120 << 16,
  safari: (17 << 16) | (5 << 8),
  ios_saf: (17 << 16) | (5 << 8),
};

// the app's build in index.html, which the hub sends on (hub.py BUILD): a hash of the bundle's content-hashed names
const buildId: Plugin = {
  name: 'hub-build',
  transformIndexHtml: {
    order: 'post',
    handler: (_html, ctx) => {
      const names = Object.keys(ctx.bundle ?? {}).filter((n) => !n.endsWith('.html'));
      names.sort();
      const id = names.length ? createHash('sha256').update(names.join('\n')).digest('hex').slice(0, 12) : 'dev';
      return [{ tag: 'meta', attrs: { name: 'hub-build', content: id }, injectTo: 'head' }];
    },
  },
};

// Glisse's stylesheet comes as a string it inserts itself (styles.css?raw): minified, its comments don't ship
const glisseCss: Plugin = {
  name: 'glisse-css',
  apply: 'build',
  transform: {
    filter: { id: /liquid-glass-ui-sdk[\\/].*\.css\?raw$/ },
    handler: (code) => {
      const css = JSON.parse(code.replace(/^export default /, '').replace(/;\s*$/, '')) as string;
      const out = transformCss({ filename: 'glisse.css', code: Buffer.from(css), minify: true, targets: CSS_TARGETS });
      return { code: `export default ${JSON.stringify(out.code.toString())};`, map: null };
    },
  },
};

export default defineConfig({
  // `@/` is src/ (the same in tsconfig.json)
  resolve: { alias: { '@': fileURLToPath(new URL('src', import.meta.url)) } },
  // genie: the dev server's React inspector for agents (genie-react.com); it never reaches a build
  plugins: [genie(), stylexPlugin, react(), buildId, glisseCss],
  // Vite's default target rewrites light-dark() into a fallback that ignores the theme toggle.
  build: {
    outDir: 'dist',
    sourcemap: false,
    target: TARGETS,
    cssTarget: TARGETS,
    // React and Query in chunks of their own: they change less often than the app, so a release re-downloads only the
    // app. What two or more pages share is one chunk, so a page opens with one round of a few files.
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'react', test: /node_modules[\\/](react|react-dom|scheduler|react-router)[\\/]/ },
            { name: 'query', test: /node_modules[\\/]@tanstack[\\/]/ },
            { name: 'shared', minShareCount: 2 },
          ],
        },
      },
    },
  },
  server: { proxy: { '/api': process.env.HUB_URL ?? 'http://127.0.0.1:7189' } },
  test: {
    // the tests live in the repo's tests/, by feature: tests/web/<feature>/unit and the design system's tests/ui/<part>/unit
    dir: fileURLToPath(new URL('../../tests', import.meta.url)),
    environment: 'jsdom',
    globals: true,
    include: ['web/**/unit/**/*.test.{ts,tsx}', 'ui/**/unit/**/*.test.{ts,tsx}'],
    setupFiles: [fileURLToPath(new URL('../../tests/web/support/setup.ts', import.meta.url))],
    css: false,
    // files share their worker's modules (no reload per file) and run in random order: tests/web/support/setup.ts
    // resets what a file changes, and a leak it misses shows as a failure in some order (AGENTS.md has the rules)
    isolate: false,
    sequence: { shuffle: true },
    // agent-bridge steps take ~1s idle and pass the 5s default when agents load the machine
    testTimeout: 20_000,
  },
});
