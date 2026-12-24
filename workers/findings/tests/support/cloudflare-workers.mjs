/**
 * Minimal Node stand-in for the `cloudflare:workers` module used by the OAuth
 * provider and the auth-server Worker entrypoint. It only models the
 * constructor shape Cloudflare uses for a fetch WorkerEntrypoint: `(ctx, env)`.
 */
export class WorkerEntrypoint {
  constructor(ctx, env) {
    this.ctx = ctx
    this.env = env
  }

  async fetch() {
    return new Response('WorkerEntrypoint shim: fetch not implemented', { status: 501 })
  }
}
