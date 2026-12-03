import path from 'path'
import { fileURLToPath } from 'url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

const ROOT = path.dirname(fileURLToPath(import.meta.url))

// Same default as lib/config.ts DEFAULT_PORT; PORT overrides both.
const BACKEND = `http://127.0.0.1:${process.env.PORT || 1420}`

// The web UI lives in web/ and builds to web/dist, which the server serves.
// In development, Vite serves the UI with hot reload on :5173 and forwards API,
// login and terminal traffic to the server on :1420. `changeOrigin` makes the
// forwarded Host header the backend's own, which its Host check expects.
export default defineConfig({
  root: path.resolve(ROOT, 'web'),
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@web': path.resolve(ROOT, 'web/src'),
      '@shared': path.resolve(ROOT, 'shared'),
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': { target: BACKEND, changeOrigin: true },
      '/login': { target: BACKEND, changeOrigin: true },
      '/term': { target: BACKEND, changeOrigin: true, ws: true },
    },
  },
})
