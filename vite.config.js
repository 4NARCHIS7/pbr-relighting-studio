import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  assetsInclude: ['**/*.vert', '**/*.frag', '**/*.glsl'],
  server: {
    port: 5173,
    open: false,
  },
});
