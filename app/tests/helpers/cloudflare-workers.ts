/** Minimal runtime stand-in for `cloudflare:workers`, so engine Durable Object classes can be unit-tested. */
export class DurableObject<Env = unknown> {
  ctx: unknown
  env: Env

  constructor(ctx: unknown, env: Env) {
    this.ctx = ctx
    this.env = env
  }
}
