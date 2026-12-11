import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  assetsInclude: ['**/*.vert', '**/*.frag', '**/*.glsl'],
  build: {
    // Never inline small GLSL shaders (relight.vert, bloom.frag) as data: URLs,
    // so fetch() stays strictly under CSP `connect-src 'self'`.
    assetsInlineLimit: 0,
    rollupOptions: {
      input: {
        main: fileURLToPath(new URL('index.html', import.meta.url)),
        demo: fileURLToPath(new URL('demo.html', import.meta.url)),
      },
    },
  },
  server: {
    port: 5173,
    open: false,
  },
});
