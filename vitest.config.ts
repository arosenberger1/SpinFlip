import path from 'path'
import { fileURLToPath } from 'url'
import { defineConfig } from 'vitest/config'

const ROOT = path.dirname(fileURLToPath(import.meta.url))

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    env: { NODE_ENV: 'test' },
    include: ['tests/**/*.test.ts', 'tests/**/*.test.tsx'],
    exclude: ['node_modules', 'web/dist'],
    setupFiles: ['tests/setup.ts'],
  },
  esbuild: {
    jsx: 'automatic',
  },
  resolve: {
    alias: {
      '@lib': path.resolve(ROOT, 'lib'),
      '@shared': path.resolve(ROOT, 'shared'),
      '@web': path.resolve(ROOT, 'web/src'),
    },
  },
})
