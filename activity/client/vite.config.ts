import { defineConfig } from 'vite';

const serverPort = Number(process.env.HOD1_SERVER_PORT ?? process.env.PORT ?? 8787);

export default defineConfig(({ mode }) => ({
  // Relative asset URLs keep working whatever path the Discord proxy mounts the bundle at.
  base: './',
  define: {
    // Compile-time switch for the INSECURE dev identity fallback. On for `vite` (development
    // mode) or when a build is explicitly made with VITE_HOD1_DEV=1; off in normal builds.
    __HOD1_DEV__: JSON.stringify(mode === 'development' || process.env.VITE_HOD1_DEV === '1'),
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': `http://127.0.0.1:${serverPort}`,
      '/ws': { target: `ws://127.0.0.1:${serverPort}`, ws: true },
    },
  },
  build: {
    target: 'es2022',
    sourcemap: true,
  },
}));
