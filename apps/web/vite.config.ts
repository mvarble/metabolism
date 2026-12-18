import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const api = process.env.API_URL ?? 'http://127.0.0.1:3998';

export default defineConfig({
  plugins: [react()],
  server: { proxy: { '/v1': api, '/oauth': api, '/mcp': api, '/.well-known': api, '/healthz': api } },
  build: { outDir: 'dist', sourcemap: false },
});
