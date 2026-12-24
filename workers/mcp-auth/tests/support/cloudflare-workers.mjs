/** Minimal Node stand-in for `cloudflare:workers` WorkerEntrypoint(ctx, env). */
export class WorkerEntrypoint {
  constructor(ctx, env) {
    this.ctx = ctx
    this.env = env
  }

  async fetch() {
    return new Response('WorkerEntrypoint shim: fetch not implemented', { status: 501 })
  }
}
