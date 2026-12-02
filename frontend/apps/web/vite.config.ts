import fs from 'fs'
import path from 'path'

import react from '@vitejs/plugin-react-swc'
import { defineConfig } from 'vite'

// Read version from package.json (prefer @glean/web package.json so desktop/release tags stay in sync)
function getAppVersion(): string {
  if (process.env.VITE_APP_VERSION) {
    return process.env.VITE_APP_VERSION
  }

  const baseDir = import.meta.dirname
  const possiblePaths = [
    './package.json',
    '../../../package.json', // Local dev: project root is 3 levels up from frontend/apps/web
    '../../package.json', // Docker: frontend root is 2 levels up from apps/web
  ]

  for (const relativePath of possiblePaths) {
    try {
      const fullPath = path.resolve(baseDir, relativePath)
      const packageJson = JSON.parse(fs.readFileSync(fullPath, 'utf-8'))
      if (packageJson.version) {
        return packageJson.version
      }
    } catch {
      // Try next path
    }
  }

  console.warn('Could not read version from package.json, using "unknown"')
  return 'unknown'
}

const appVersion = getAppVersion()
const host = process.env.TAURI_DEV_HOST

export default defineConfig(() => {
  return {
    define: {
      'import.meta.env.VITE_APP_VERSION': JSON.stringify(appVersion),
    },
    clearScreen: false,
    envPrefix: ['VITE_', 'TAURI_ENV_*'],
    plugins: [react()],
    resolve: {
      alias: {
        '@': path.resolve(import.meta.dirname, './src'),
      },
    },
    server: {
      port: 3000,
      strictPort: true,
      host: host || false,
      hmr: host
        ? {
            protocol: 'ws',
            host,
            port: 3001,
          }
        : undefined,
      watch: {
        ignored: ['**/src-tauri/**'],
      },
      proxy: {
        // Proxy API requests to backend server (for web mode)
        '/api': {
          target: 'http://localhost:8000',
          changeOrigin: true,
        },
      },
    },
    base: '/',
    build: {
      outDir: 'dist',
      emptyOutDir: true,
      ...(process.env.TAURI_ENV_PLATFORM && {
        target: process.env.TAURI_ENV_PLATFORM === 'windows' ? 'chrome105' : 'safari13',
      }),
      ...(process.env.TAURI_ENV_DEBUG && {
        minify: false,
        sourcemap: true,
      }),
    },
  }
})
