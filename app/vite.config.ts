import { defineConfig } from 'vite'
import type { Plugin } from 'vite'
import { fileURLToPath, URL } from 'node:url'
import { execSync } from 'node:child_process'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { VitePWA } from 'vite-plugin-pwa'

function buildSha(): string {
  if (process.env.CF_PAGES_COMMIT_SHA) return process.env.CF_PAGES_COMMIT_SHA.slice(0, 7)
  try {
    return execSync('git rev-parse --short HEAD').toString().trim()
  } catch {
    return 'nogit'
  }
}

/**
 * 本地开发没有 Pages Functions（线上 /audio/* 由 functions/audio 读 R2）。
 * 这里把 /audio/v1/... 映射到本机的真实文件：整集音频用 public/audio 的源文件，
 * 切句原声用 media-build/clips。只在 vite dev 生效，不进构建产物。
 */
function localAudio(): Plugin {
  const root = fileURLToPath(new URL('..', import.meta.url)).replace(/\\/g, '/')
  return {
    name: 'local-audio',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        const episode = req.url?.match(/^\/audio\/v1\/(?:standard|high)\/([a-z0-9_-]+)\.(?:mp3|m4a)$/)
        if (episode) req.url = `/audio/${episode[1]}.m4a`
        const clip = req.url?.match(/^\/audio\/v1\/clips\/([a-z0-9_-]+\/\d+-\d+\.m4a)$/)
        if (clip) req.url = `/@fs/${root}media-build/clips/${clip[1]}`
        next()
      })
    },
  }
}

export default defineConfig({
  define: {
    __BUILD_SHA__: JSON.stringify(buildSha()),
    __BUILD_TIME__: JSON.stringify(new Date().toISOString().slice(0, 16).replace('T', ' ')),
  },
  plugins: [
    localAudio(),
    react(),
    tailwindcss(),
    VitePWA({
      registerType: 'autoUpdate',
      injectRegister: null,
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.ts',
      manifest: {
        name: '每日听力',
        short_name: '每日听力',
        description: '英语学习播客精听 + 原版英文书阅读 + 六级 FSRS 背词与 AI 伴学',
        theme_color: '#FFFFFF',
        background_color: '#FFFFFF',
        display: 'standalone',
        start_url: '.',
        icons: [
          { src: '/icons/horse-v1-192.png', sizes: '192x192', type: 'image/png' },
          { src: '/icons/horse-v1-512.png', sizes: '512x512', type: 'image/png' },
          { src: '/icons/horse-v1-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      injectManifest: {
        globPatterns: ['**/*.{js,css,html,webmanifest}'],
      },
      devOptions: { enabled: false },
    }),
  ],
  publicDir: '../public',
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  build: {
    copyPublicDir: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/react') || id.includes('node_modules/react-dom')) return 'vendor-react'
          if (id.includes('node_modules/dexie') || id.includes('node_modules/ts-fsrs')) return 'vendor-data'
          if (id.includes('node_modules/radix-ui') || id.includes('node_modules/lucide-react')) return 'vendor-ui'
          if (id.includes('node_modules/fflate')) return 'vendor-epub'
        },
      },
    },
  },
  server: {
    host: '0.0.0.0',
    port: 3000,
    strictPort: true,
    allowedHosts: true,
    fs: { allow: ['..'] },
  },
  preview: {
    host: '0.0.0.0',
    port: 3000,
    allowedHosts: true,
  },
})
