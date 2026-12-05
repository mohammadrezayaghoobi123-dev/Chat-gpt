export class AdmissionIssuanceRegistry {
  constructor(ctx) {
    this.ctx = ctx;
  }

  async fetch() {
    return Response.json({ error: { code: "NOT_IMPLEMENTED" } }, { status: 501 });
  }
}

export default {
  async fetch() {
    return Response.json({ error: { code: "NOT_IMPLEMENTED" } }, { status: 501 });
  },
};
