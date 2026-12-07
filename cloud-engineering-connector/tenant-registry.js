import { DurableObject } from "cloudflare:workers";

export class TenantRegistry extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
  }
}
