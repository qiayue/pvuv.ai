// Test stand-in for the `cloudflare:workers` module (only what shared/ uses).
export class DurableObject {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; }
}
