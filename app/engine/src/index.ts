/**
 * daily-listening-engine — background content processing Worker.
 *
 * The Worker itself only validates and routes (cheap on CPU); every heavy step
 * runs inside the per-episode Durable Object. Entry points:
 *   fetch     — app API (through the Pages service binding), Apify webhooks, admin
 *   queue     — parallel translation/ASR lanes
 *   scheduled — compensation: wake episodes whose alarms/lanes were lost
 */
import { assertPublicHttpUrl } from '../../functions/_lib/cf-ai.ts'
import type { CreateEpisodeRequest } from '../../shared/engine-protocol.ts'
import { ENGINE_DEVICE_HEADER, isEngineEpisodeId, podcastEpisodeId, youtubeEpisodeId } from '../../shared/engine-protocol.ts'
import type { Env, LaneMessage } from './env.ts'
import { fallbackProvider, primaryProvider } from './config.ts'
import { chatStream } from './lib/providers.ts'
import type { ProviderError } from './lib/providers.ts'
import { fetchNativeYoutube } from './lib/sources/youtube-native.ts'

export { EpisodeEngine } from './episode.ts'
export { ProviderGate } from './gate.ts'

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
})

function safeEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

function stub(env: Env, id: string) {
  return env.EPISODES.get(env.EPISODES.idFromName(id))
}

function device(request: Request): string {
  const raw = request.headers.get(ENGINE_DEVICE_HEADER) ?? ''
  return /^[A-Za-z0-9_-]{8,64}$/.test(raw) ? raw : ''
}

function cleanUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined
  if (value.length > 2048) throw new Error('url_too_long')
  return assertPublicHttpUrl(value).toString()
}

function parseCreate(body: unknown): CreateEpisodeRequest & { id: string } {
  const input = (body ?? {}) as Record<string, unknown>
  const title = typeof input.title === 'string' ? input.title.slice(0, 300) : undefined
  const author = typeof input.author === 'string' ? input.author.slice(0, 200) : undefined
  const durationSec = typeof input.durationSec === 'number' && input.durationSec > 0 && input.durationSec < 86_400 ? input.durationSec : undefined
  const position = typeof input.position === 'number' && input.position >= 0 && input.position < 86_400 ? input.position : undefined
  if (input.kind === 'youtube') {
    if (typeof input.videoId !== 'string' || !/^[A-Za-z0-9_-]{11}$/.test(input.videoId)) throw new Error('bad_video_id')
    return { id: youtubeEpisodeId(input.videoId), kind: 'youtube', videoId: input.videoId, title, author, durationSec, position }
  }
  if (input.kind === 'podcast') {
    const audioUrl = cleanUrl(input.audioUrl)
    if (!audioUrl) throw new Error('bad_audio_url')
    return {
      id: podcastEpisodeId(audioUrl), kind: 'podcast', audioUrl,
      feedUrl: cleanUrl(input.feedUrl), transcriptUrl: cleanUrl(input.transcriptUrl),
      title, author, durationSec, position,
    }
  }
  throw new Error('bad_kind')
}

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url)
  const path = url.pathname.replace(/^\/api\/engine/, '')

  if (path === '/v1/health') return json({ ok: true, ling: Boolean(env.LING_API_KEY), apify: Boolean(env.APIFY_API_TOKEN) })

  if (path === '/v1/internal/youtube-audio' && request.method === 'GET') {
    const token = request.headers.get('Authorization')?.replace(/^Bearer\s+/i, '') ?? ''
    const authorized = url.hostname === 'engine' || (Boolean(env.ADMIN_TOKEN) && safeEqual(token, env.ADMIN_TOKEN?.trim() ?? ''))
    if (!authorized) return json({ error: 'forbidden' }, 403)
    const videoId = (url.searchParams.get('v') ?? '').trim()
    if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) return json({ error: 'bad_video_id' }, 400)
    const quality = url.searchParams.get('q') === 'high' ? 'high' : 'standard'
    const rawItag = Number(url.searchParams.get('itag') ?? 0)
    const pinnedItag = Number.isSafeInteger(rawItag) && rawItag > 0 ? rawItag : undefined
    const continent = (url.searchParams.get('continent') ?? '').toUpperCase()
    const excluded = new Set((url.searchParams.get('exclude') ?? '').split(',').map(s => s.trim()).filter(Boolean))
    const allHints = ['wnam', 'weur', 'apac', 'enam'] as const
    const preferred = new Set<string>(
      continent === 'EU' || continent === 'AF' ? ['weur']
        : continent === 'AS' || continent === 'OC' ? ['apac']
        : continent === 'NA' || continent === 'SA' ? ['enam', 'wnam']
        : [],
    )
    const activeHints = allHints.filter(h => !excluded.has(h))
    const hints = activeHints.length ? activeHints : [...allHints]
    const hasPreferred = hints.some(h => preferred.has(h))
    const seed = Math.floor(Date.now() / 1000)
    try {
      const winner = await Promise.any(hints.map(async (hint, index) => {
        if (hasPreferred && !preferred.has(hint)) {
          await new Promise(resolve => setTimeout(resolve, 400))
        }
        const slot = (seed + index) % 4
        const resolver = env.GATE.get(env.GATE.idFromName(`yt-audio-pool-${hint}-${slot}`), { locationHint: hint })
        const result = await resolver.resolveYoutubeAudio(videoId, quality, pinnedItag)
        if (!result) throw new Error(`no_audio_${hint}`)
        return { ...result, region: hint }
      }))
      return json(winner, 200)
    } catch {
      return json({ error: 'audio_unavailable' }, 502)
    }
  }

  if (path === '/v1/episodes' && request.method === 'POST') {
    let input: CreateEpisodeRequest & { id: string }
    try {
      input = parseCreate(await request.json())
    } catch (error) {
      return json({ error: 'invalid_request', code: (error as Error).message }, 400)
    }
    return stub(env, input.id).fetch('https://do/create', {
      method: 'POST', body: JSON.stringify({ ...input, device: device(request) }),
    })
  }

  const match = /^\/v1\/episodes\/([^/]+)\/(state|playhead|interest)$/.exec(path)
  if (match) {
    const [, id, action] = match
    if (!isEngineEpisodeId(id)) return json({ error: 'bad_episode_id' }, 400)
    if (action === 'state' && request.method === 'GET') {
      const qs = new URLSearchParams()
      const since = Number(url.searchParams.get('since') ?? 0)
      if (Number.isSafeInteger(since) && since > 0) qs.set('since', String(since))
      const rev = url.searchParams.get('rev')
      if (rev && /^r[0-9a-z]+_[0-9a-f]{16}$/.test(rev)) qs.set('rev', rev)
      return stub(env, id).fetch(`https://do/state?${qs}`)
    }
    if (action === 'playhead' && request.method === 'POST') {
      const body = await request.json().catch(() => ({})) as { t?: unknown; since?: unknown; rev?: unknown }
      const t = Number(body.t)
      if (!Number.isFinite(t) || t < 0 || t > 86_400) return json({ error: 'bad_time' }, 400)
      const since = Number.isSafeInteger(body.since) ? body.since : 0
      const rev = typeof body.rev === 'string' && /^r[0-9a-z]+_[0-9a-f]{16}$/.test(body.rev) ? body.rev : undefined
      return stub(env, id).fetch('https://do/playhead', { method: 'POST', body: JSON.stringify({ t, since, rev }) })
    }
    if (action === 'interest' && request.method === 'POST') {
      const body = await request.json().catch(() => ({})) as { active?: unknown }
      const who = device(request)
      if (!who) return json({ error: 'device_required' }, 400)
      return stub(env, id).fetch('https://do/interest', { method: 'POST', body: JSON.stringify({ device: who, active: body.active !== false }) })
    }
    return json({ error: 'method_not_allowed' }, 405)
  }

  if (path === '/apify/webhook' && request.method === 'POST') {
    const secret = env.APIFY_WEBHOOK_SECRET?.trim() ?? ''
    if (!safeEqual(url.searchParams.get('secret') ?? '', secret)) return json({ error: 'forbidden' }, 403)
    const ep = url.searchParams.get('ep') ?? ''
    const nonce = url.searchParams.get('nonce') ?? ''
    if (!isEngineEpisodeId(ep) || !/^[0-9a-f-]{36}$/.test(nonce)) return json({ error: 'bad_request' }, 400)
    const body = await request.json().catch(() => ({})) as { runId?: unknown }
    const runId = typeof body.runId === 'string' && /^[A-Za-z0-9]{8,32}$/.test(body.runId) ? body.runId : undefined
    // The payload is only a hint; the episode re-reads the run from the Apify API.
    return stub(env, ep).fetch('https://do/apify', { method: 'POST', body: JSON.stringify({ nonce, runId }) })
  }

  if (path.startsWith('/v1/admin/')) {
    const token = request.headers.get('Authorization')?.replace(/^Bearer\s+/i, '') ?? ''
    if (!safeEqual(token, env.ADMIN_TOKEN?.trim() ?? '')) return json({ error: 'forbidden' }, 403)
    if (path === '/v1/admin/episodes') {
      const rows = await env.DB.prepare('SELECT * FROM episodes ORDER BY created_at DESC LIMIT 200').all()
      return json(rows.results)
    }
    if (path === '/v1/admin/gate') {
      const gate = env.GATE.get(env.GATE.idFromName('global'))
      if (request.method === 'POST') await gate.resetStats()
      return json(await gate.snapshot())
    }
    const admin = /^\/v1\/admin\/episodes\/([^/]+)\/(debug|kick|selftest|retry|fault)$/.exec(path)
    if (admin && isEngineEpisodeId(admin[1])) {
      if (admin[2] === 'selftest') return stub(env, admin[1]).fetch(`https://do/selftest${url.search}`)
      if (admin[2] === 'retry') return stub(env, admin[1]).fetch('https://do/retry', { method: 'POST' })
      if (admin[2] === 'fault') return stub(env, admin[1]).fetch('https://do/fault', { method: 'POST', body: await request.text() })
      return admin[2] === 'debug'
        ? stub(env, admin[1]).fetch('https://do/debug')
        : stub(env, admin[1]).fetch('https://do/kick', { method: 'POST' })
    }
    if (path === '/v1/admin/selftest') {
      // Provider and YouTube reachability from this Worker (not from a Durable Object).
      const provider = url.searchParams.get('provider') === 'fallback' ? fallbackProvider(env) : primaryProvider(env)
      const out: Record<string, unknown> = {}
      if (provider) {
        try {
          const r = await chatStream(provider, '把英文翻译成中文。只输出 JSON Lines：{"i":1,"zh":"..."}', '{"target":[{"i":1,"en":"Good morning, everyone."}]}',
            { maxTokens: 80, signal: AbortSignal.timeout(30_000), onDelta: () => {} })
          out.provider = { ok: true, model: provider.model, text: r.text.slice(0, 200), ms: r.totalMs, first: r.firstTokenMs }
        } catch (error) {
          out.provider = { ok: false, model: provider.model, code: (error as ProviderError).code, status: (error as ProviderError).status }
        }
      }
      const video = url.searchParams.get('v')
      if (video && /^[A-Za-z0-9_-]{11}$/.test(video)) {
        const native = await fetchNativeYoutube(video, AbortSignal.timeout(12_000))
        out.native = { kind: native.kind, reason: 'reason' in native ? native.reason : undefined, cues: native.kind === 'track' ? native.track.cues.length : 0 }
      }
      out.colo = (request as Request & { cf?: { colo?: string } }).cf?.colo
      return json(out)
    }
    if (path === '/v1/admin/costs') {
      const rows = await env.DB.prepare(`SELECT COUNT(*) AS episodes, SUM(apify_usd) AS apify_usd, SUM(ai_usd) AS ai_usd,
        SUM(ai_in) AS ai_in, SUM(ai_out) AS ai_out, SUM(ai_requests) AS ai_requests, SUM(asr_sec) AS asr_sec FROM episodes`).first()
      return json(rows)
    }
  }
  return json({ error: 'not_found' }, 404)
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await route(request, env)
    } catch (error) {
      console.warn('engine route failed', (error as Error)?.message)
      return json({ error: 'engine_error' }, 500)
    }
  },

  async queue(batch: MessageBatch<LaneMessage>, env: Env): Promise<void> {
    await Promise.all(batch.messages.map(async message => {
      const { episodeId, lane } = message.body ?? {} as LaneMessage
      if (!isEngineEpisodeId(episodeId) || typeof lane !== 'string') { message.ack(); return }
      try {
        await stub(env, episodeId).runLane(lane)
        message.ack()
      } catch {
        message.retry({ delaySeconds: Math.min(60, 5 * (message.attempts + 1)) })
      }
    }))
  },

  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    const stale = Date.now() - 3 * 60_000
    const rows = await env.DB.prepare(`SELECT id FROM episodes WHERE cancelled = 0
        AND NOT (translation_status = 'complete' OR caption_status IN ('no_captions', 'failed'))
        AND heartbeat_at < ? ORDER BY heartbeat_at LIMIT 25`).bind(stale).all<{ id: string }>()
    await Promise.allSettled((rows.results ?? []).map(row => stub(env, row.id).kick()))
  },
} satisfies ExportedHandler<Env, LaneMessage>
