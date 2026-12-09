import { DurableObject } from "cloudflare:workers";

export class SecurityGateLedger extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx.blockConcurrencyWhile(async () => {});
  }
}
