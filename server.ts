/** Local preview adapts HTTP to the same handlers deployed on Pages. */
import express from 'express'
import compression from 'compression'
import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { CfEnv, CfPagesContext } from './app/functions/_lib/cf-ai.ts'
import { assertPublicHttpUrl, jsonResp } from './app/functions/_lib/cf-ai.ts'
import { onRequestPost as lookupWord } from './app/functions/api/lookup.ts'
import { onRequestPost as explain } from './app/functions/api/ai/explain-sentence.ts'
import { onRequestPost as extract } from './app/functions/api/ai/extract-vocab.ts'
import { onRequestGet as aiProfiles } from './app/functions/api/ai/profiles.ts'
import { onRequestPost as translate } from './app/functions/api/ai/translate-podcast.ts'
import { onRequestPost as transcribe } from './app/functions/api/ai/transcribe-podcast.ts'
import { onRequestPost as metrics } from './app/functions/api/ui-metrics.ts'
import { onRequestGet as searchPodcasts } from './app/functions/api/podcasts/search.ts'
import { onRequestGet as feed } from './app/functions/api/podcasts/feed.ts'
import { onRequestGet as audio, onRequestHead as audioHead } from './app/functions/api/podcasts/audio-proxy.ts'
import { onRequestGet as searchVideos } from './app/functions/api/youtube/search.ts'
import { onRequestGet as importVideo } from './app/functions/api/youtube/import.ts'
import { onRequestGet as youtubeAudio, onRequestHead as youtubeAudioHead } from './app/functions/api/youtube/audio.ts'

const ROOT = dirname(fileURLToPath(import.meta.url))
const PUBLIC = join(ROOT, 'public'), APP = join(ROOT, 'app'), DIST = join(APP, 'dist')
const routes: Record<string, (context: CfPagesContext) => Promise<Response>> = {
  'POST /api/lookup': lookupWord,
  'POST /api/ai/explain-sentence': explain,
  'POST /api/ai/extract-vocab': extract,
  'POST /api/ai/translate-podcast': translate,
  'GET /api/ai/profiles': aiProfiles,
  'POST /api/ai/transcribe-podcast': transcribe,
  'POST /api/ui-metrics': metrics,
  'GET /api/podcasts/search': searchPodcasts,
  'GET /api/podcasts/feed': feed,
  'GET /api/podcasts/audio-proxy': audio,
  'HEAD /api/podcasts/audio-proxy': audioHead,
  'GET /api/youtube/search': searchVideos,
  'GET /api/youtube/import': importVideo,
  'GET /api/youtube/audio': youtubeAudio,
  'HEAD /api/youtube/audio': youtubeAudioHead,
}

/** Bounded preview cache; production continues using Cloudflare's Cache API. */
export function previewCache(): NonNullable<CfEnv['CACHE']> {
  const entries = new Map<string, { bytes: ArrayBuffer; status: number; headers: Headers; expires: number }>()
  let size = 0
  const key = (input: RequestInfo | URL) => input instanceof Request ? input.url : String(input)
  const remove = (url: string) => { size -= entries.get(url)?.bytes.byteLength ?? 0; entries.delete(url) }
  return {
    async match(input) {
      const url = key(input), hit = entries.get(url)
      if (!hit) return undefined
      if (hit.expires <= Date.now()) { remove(url); return undefined }
      entries.delete(url); entries.set(url, hit)
      return new Response(hit.bytes.slice(0), { status: hit.status, headers: hit.headers })
    },
    async put(input, response) {
      const ttl = Number(/max-age=(\d+)/.exec(response.headers.get('cache-control') ?? '')?.[1] ?? 0)
      if (!ttl || !response.ok) return
      const bytes = await response.arrayBuffer()
      if (bytes.byteLength > 2 * 1024 * 1024) return
      const url = key(input)
      remove(url)
      entries.set(url, { bytes, status: response.status, headers: new Headers(response.headers), expires: Date.now() + ttl * 1000 })
      size += bytes.byteLength
      while (entries.size > 800 || size > 32 * 1024 * 1024) remove(entries.keys().next().value!)
    },
  }
}

export async function checkPublicDns(url: URL) {
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const answers = isIP(host) ? [{ address: host }] : await lookup(host, { all: true })
  if (!answers.length) throw new Error('目标主机解析失败')
  for (const { address } of answers) {
    assertPublicHttpUrl(`http://${address.includes(':') ? `[${address}]` : address}`)
  }
}

export function createApp(overrides: Partial<CfEnv> = {}) {
  const env: CfEnv = {
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    GEMINI_MODEL: process.env.GEMINI_MODEL || 'gemini-4-hydrogen',
    LING_API_KEY: process.env.LING_API_KEY,
    LING_OFFICIAL_API_KEY: process.env.LING_OFFICIAL_API_KEY,
    LING_OFFICIAL_MODELS: process.env.LING_OFFICIAL_MODELS,
    TRANSLATION_PROVIDER: process.env.TRANSLATION_PROVIDER,
    TRANSLATION_API_BASE_URL: process.env.TRANSLATION_API_BASE_URL,
    TRANSLATION_MODEL: process.env.TRANSLATION_MODEL,
    TRANSLATION_API_KEY: process.env.TRANSLATION_API_KEY,
    TRANSLATION_TIMEOUT_MS: process.env.TRANSLATION_TIMEOUT_MS,
    TRANSLATION_CONCURRENCY: process.env.TRANSLATION_CONCURRENCY,
    TRANSLATION_STREAMING: process.env.TRANSLATION_STREAMING,
    CACHE: previewCache(), CHECK_PUBLIC_URL: checkPublicDns,
    ASSETS: { async fetch(input) {
      const url = new URL(input instanceof Request ? input.url : String(input))
      const file = resolve(PUBLIC, `.${decodeURIComponent(url.pathname)}`)
      if (!file.startsWith(PUBLIC + sep)) return new Response(null, { status: 404 })
      try { return new Response(new Uint8Array(await readFile(file)), { headers: { 'Content-Type': 'application/json' } }) }
      catch { return new Response(null, { status: 404 }) }
    } },
    ...overrides,
  }
  const app = express().disable('x-powered-by')
  app.use(compression({
    threshold: 512,
    filter: (req, res) => {
      if (req.headers.accept?.includes('text/event-stream')) return false
      if (res.getHeader('Content-Type')?.toString().includes('text/event-stream')) return false
      return compression.filter(req, res)
    },
  }))
  app.use('/api', (req, res, next) => express.raw({ type: () => true,
    limit: req.path === '/ai/transcribe-podcast' ? '20mb' : '2mb',
  })(req, res, next))
  app.use('/api', async (req, res) => {
    const handler = routes[`${req.method} ${req.path.startsWith('/api/') ? req.path : '/api' + req.path}`]
    if (!handler) { res.status(404).json({ error: 'Unknown API route' }); return }
    const controller = new AbortController()
    req.once('aborted', () => controller.abort())
    res.once('close', () => { if (!res.writableEnded) controller.abort() })
    try {
      const headers = new Headers()
      for (const [key, value] of Object.entries(req.headers)) if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(', ') : value)
      const request = new Request(`${req.protocol}://${req.get('host')}${req.originalUrl}`, {
        method: req.method, headers, signal: controller.signal,
        body: !['GET', 'HEAD'].includes(req.method) && req.body?.length ? new Uint8Array(req.body) : undefined,
      })
      const response = await handler({ request, env, waitUntil: promise => { void promise.catch(() => {}) } })
      res.status(response.status)
      response.headers.forEach((value, key) => res.setHeader(key, value))
      if (response.headers.get('content-type')?.includes('text/event-stream')) res.flushHeaders()
      if (!response.body || req.method === 'HEAD') res.end()
      else await pipeline(Readable.fromWeb(response.body as import('node:stream/web').ReadableStream), res)
    } catch {
      if (!res.headersSent) { const response = jsonResp({ error: '请求暂未完成，请稍后重试' }, 502); res.status(502).type('json').send(await response.text()) }
      else res.end()
    }
  })
  return app
}

async function startServer() {
  const app = createApp()
  if (process.env.NODE_ENV !== 'production') {
    const requireFromApp = createRequire(join(APP, 'package.json'))
    const { createServer } = await import(pathToFileURL(requireFromApp.resolve('vite')).href) as typeof import('vite')
    const vite = await createServer({ root: APP, configFile: join(APP, 'vite.config.ts'),
      server: { middlewareMode: true, allowedHosts: true }, appType: 'spa' })
    app.use(vite.middlewares)
  } else {
    app.use('/dict', express.static(join(PUBLIC, 'dict'), { maxAge: '365d', immutable: true }))
    app.use('/covers', express.static(join(PUBLIC, 'covers'), { maxAge: '30d' }))
    app.use('/examples', express.static(join(PUBLIC, 'examples'), { maxAge: '7d' }))
    app.use(express.static(PUBLIC, { maxAge: '1h' }))
    if (existsSync(DIST)) {
      app.use(express.static(DIST, { maxAge: '7d' }))
      app.get('/{*path}', (_req, res) => res.sendFile(join(DIST, 'index.html')))
    }
  }
  const port = Number(process.env.PORT || 3000)
  app.listen(port, '0.0.0.0', () => console.log(`Daily Listening server ready at http://0.0.0.0:${port}`))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) void startServer()
