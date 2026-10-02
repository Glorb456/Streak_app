import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  // Served under /send/ by the Streak nginx, so the built asset URLs have to
  // carry that prefix — with the default '/' the app would 404 on its own JS.
  base: '/send/',
  plugins: [react()],
  server: {
    // Dev only. In production all three apps sit behind one nginx (and
    // therefore one oauth2-proxy session); here the send API is its own uvicorn.
    proxy: {
      '/api/send': 'http://localhost:8002',
    },
  },
})
