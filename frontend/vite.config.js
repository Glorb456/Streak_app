import react from '@vitejs/plugin-react'
import { readFileSync } from 'node:fs'
import { defineConfig } from 'vite'

// Build stamp, surfaced in the sync menu. A tab running an old bundle (stale
// browser cache, or a container that was never rebuilt) is invisible from the
// inside otherwise.
const BUILD_ID = new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC'

// The release number shown at the foot of the settings menu. Bump "version"
// in package.json to change it.
const APP_VERSION = JSON.parse(readFileSync(new URL('./package.json', import.meta.url))).version

export default defineConfig({
  plugins: [react()],
  define: {
    __BUILD_ID__: JSON.stringify(BUILD_ID),
    __APP_VERSION__: JSON.stringify(APP_VERSION),
  },
  server: {
    // Dev only. Longest prefix first: Send's API is its own uvicorn.
    proxy: {
      '/api/send': 'http://localhost:8002',
      '/api': 'http://localhost:8000',
    },
  },
})
