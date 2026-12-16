/**
 * Same-origin proxy to the background content engine (service binding ENGINE).
 * The PWA never talks to the engine's workers.dev URL directly, and Pages does no
 * parsing here, so this function stays far below the CPU limit.
 */
import type { CfPagesContext } from '../../_lib/cf-ai'
import { jsonResp, overEdgeRateLimit } from '../../_lib/cf-ai'

export const onRequest = async (context: CfPagesContext): Promise<Response> => {
  const engine = context.env.ENGINE
  if (!engine) return jsonResp({ error: '后台处理服务暂未启用', code: 'engine_unavailable' }, 503)
  const url = new URL(context.request.url)
  const path = url.pathname.replace(/^\/api\/engine/, '')
  if (!/^\/v1\/(?:health|episodes(?:\/[A-Za-z0-9_-]{1,40}\/(?:state|playhead|interest))?)$/.test(path)) {
    return jsonResp({ error: 'not_found' }, 404)
  }
  if (context.request.method === 'POST' && path === '/v1/episodes') {
    const ip = context.request.headers.get('CF-Connecting-IP') ?? 'unknown'
    if (await overEdgeRateLimit(ip, 'engine-create', 30, 60)) {
      return jsonResp({ error: '导入请求过于频繁，请稍后重试', code: 'rate_limited' }, 429)
    }
  }
  const target = new URL(`https://engine${path}${url.search}`)
  const headers = new Headers()
  for (const name of ['Content-Type', 'X-DTL-Device']) {
    const value = context.request.headers.get(name)
    if (value) headers.set(name, value)
  }
  return engine.fetch(new Request(target, {
    method: context.request.method,
    headers,
    body: context.request.method === 'GET' || context.request.method === 'HEAD' ? undefined : context.request.body,
  }))
}
