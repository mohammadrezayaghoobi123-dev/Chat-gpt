import test from "node:test";
import assert from "node:assert/strict";
import { HttpCasAnchorStore, HttpCasAnchorError } from "../security-gate-http-cas-anchor.js";

const scope = ["MBREG1", "registry-a", "security-gate", "witness-a", "log-a"];
const record = {
  protocol: "MBREG1", registryId: "registry-a", trustDomain: "security-gate",
  witnessId: "witness-a", logId: "log-a", treeSize: 7,
  treeRootHash: "a".repeat(64), sequence: 4, revision: 9,
  checkpointDigest: "b".repeat(64), issuedAt: "2026-12-15T12:00:00Z",
};
const etag = '"anchor-v7"';
const canonical = value => {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  return "{" + Object.keys(value).sort().map(key => JSON.stringify(key) + ":" + canonical(value[key])).join(",") + "}";
};

function withFetch(handler, run) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  return Promise.resolve().then(run).finally(() => { globalThis.fetch = original; });
}

test("GET validates scoped record and returns strong ETag as opaque token", async () => {
  await withFetch(async (url, options) => {
    assert.match(String(url), /^https:\/\/anchor\.example\/v1\/anchors\//);
    assert.equal(new URL(String(url)).pathname.split("/").at(-1), Buffer.from(JSON.stringify(scope)).toString("base64url"));
    assert.equal(options.method, "GET");
    assert.equal(options.headers.Authorization, "Bearer secret-from-binding");
    return new Response(canonical(record), {
      status: 200, headers: { "content-type": "application/json", etag },
    });
  }, async () => {
    const store = new HttpCasAnchorStore({
      baseUrl: "https://anchor.example", bearerTokenProvider: () => "secret-from-binding",
    });
    const result = await store.readAnchor(scope);
    assert.equal(result.token, etag);
    assert.equal(result.treeSize, 7);
  });
});

test("404 is missing state and never bootstraps Genesis", async () => {
  await withFetch(async () => new Response(null, { status: 404 }), async () => {
    const store = new HttpCasAnchorStore({ baseUrl: "https://anchor.example", bearerTokenProvider: () => "secret" });
    assert.equal(await store.readAnchor(scope), null);
  });
});


test("duplicate JSON members are rejected", async () => {
  const duplicate = canonical(record).replace('"protocol":"MBREG1"', '"protocol":"MBREG1","protocol":"MBREG1"');
  await withFetch(async () => new Response(duplicate, {
    status: 200, headers: { "content-type": "application/json", etag },
  }), async () => {
    const store = new HttpCasAnchorStore({ baseUrl: "https://anchor.example", bearerTokenProvider: () => "secret" });
    await assert.rejects(store.readAnchor(scope), error => error.code === "ANCHOR_CORRUPT");
  });
});

test("secret provider failure is typed", async () => {
  const store = new HttpCasAnchorStore({
    baseUrl: "https://anchor.example",
    bearerTokenProvider: () => { throw new Error("secret lookup failed"); },
  });
  await assert.rejects(store.readAnchor(scope), error => error.code === "ANCHOR_AUTH_UNAVAILABLE");
});

test("weak ETag and wrong scope fail closed", async () => {
  await withFetch(async () => new Response(canonical(record), {
    status: 200, headers: { "content-type": "application/json", etag: 'W/"weak"' },
  }), async () => {
    const store = new HttpCasAnchorStore({ baseUrl: "https://anchor.example", bearerTokenProvider: () => "secret" });
    await assert.rejects(store.readAnchor(scope), error => error instanceof HttpCasAnchorError && error.code === "ANCHOR_CORRUPT");
  });
  await withFetch(async () => new Response(canonical({ ...record, registryId: "other" }), {
    status: 200, headers: { "content-type": "application/json", etag },
  }), async () => {
    const store = new HttpCasAnchorStore({ baseUrl: "https://anchor.example", bearerTokenProvider: () => "secret" });
    await assert.rejects(store.readAnchor(scope), error => error.code === "ANCHOR_SCOPE_INVALID");
  });
});

test("PUT uses mandatory If-Match and maps 412 to conflict", async () => {
  await withFetch(async (_url, options) => {
    assert.equal(options.method, "PUT");
    assert.equal(options.headers["If-Match"], etag);
    const sent = JSON.parse(options.body);
    assert.equal(sent.treeSize, 8);
    assert.equal(Object.hasOwn(sent, "token"), false);
    return new Response(null, { status: 412 });
  }, async () => {
    const store = new HttpCasAnchorStore({ baseUrl: "https://anchor.example", bearerTokenProvider: () => "secret" });
    assert.equal(await store.compareAndSwap(scope, etag, { ...record, treeSize: 8 }), false);
  });
});


test("successful PUT requires a server-issued strong ETag", async () => {
  await withFetch(async (_url, options) => {
    assert.equal(options.method, "PUT");
    assert.equal(options.headers["If-Match"], etag);
    return new Response(null, { status: 204, headers: { etag: '"anchor-v8"' } });
  }, async () => {
    const store = new HttpCasAnchorStore({ baseUrl: "https://anchor.example", bearerTokenProvider: () => "secret" });
    assert.equal(await store.compareAndSwap(scope, etag, { ...record, treeSize: 8 }), true);
  });
});

test("unconditional and weak ETag writes are rejected before network", async () => {
  let calls = 0;
  await withFetch(async () => { calls += 1; return new Response(null, { status: 204 }); }, async () => {
    const store = new HttpCasAnchorStore({ baseUrl: "https://anchor.example", bearerTokenProvider: () => "secret" });
    await assert.rejects(store.compareAndSwap(scope, "*", record), error => error.code === "ANCHOR_TOKEN_INVALID");
    await assert.rejects(store.compareAndSwap(scope, 'W/"weak"', record), error => error.code === "ANCHOR_TOKEN_INVALID");
    assert.equal(calls, 0);
  });
});


test("redirects, missing preconditions and server failures are classified", async () => {
  for (const [status, code] of [[302, "ANCHOR_REDIRECT_REJECTED"], [428, "ANCHOR_PRECONDITION_REQUIRED"], [503, "ANCHOR_HTTP_UNAVAILABLE"]]) {
    await withFetch(async () => new Response(null, { status, headers: status === 302 ? { location: "https://evil.example/" } : {} }), async () => {
      const store = new HttpCasAnchorStore({ baseUrl: "https://anchor.example", bearerTokenProvider: () => "secret" });
      await assert.rejects(store.readAnchor(scope), error => error.code === code);
    });
  }
});

test("oversized and unknown-field records fail closed", async () => {
  await withFetch(async () => new Response("x".repeat(300), {
    status: 200, headers: { "content-type": "application/json", "content-length": "300", etag },
  }), async () => {
    const store = new HttpCasAnchorStore({
      baseUrl: "https://anchor.example", bearerTokenProvider: () => "secret", maxResponseBytes: 256,
    });
    await assert.rejects(store.readAnchor(scope), error => error.code === "ANCHOR_RESPONSE_TOO_LARGE");
  });
  await withFetch(async () => new Response(canonical({ ...record, unexpected: true }), {
    status: 200, headers: { "content-type": "application/json", etag },
  }), async () => {
    const store = new HttpCasAnchorStore({ baseUrl: "https://anchor.example", bearerTokenProvider: () => "secret" });
    await assert.rejects(store.readAnchor(scope), error => error.code === "ANCHOR_CORRUPT");
  });
});

test("CAS rejects invalid replacement state before any network call", async () => {
  let calls = 0;
  await withFetch(async () => { calls += 1; return new Response(null, { status: 204, headers: { etag: '"next"' } }); }, async () => {
    const store = new HttpCasAnchorStore({ baseUrl: "https://anchor.example", bearerTokenProvider: () => "secret" });
    await assert.rejects(store.compareAndSwap(scope, etag, { ...record, treeSize: -1 }), error => error.code === "ANCHOR_RECORD_INVALID");
    await assert.rejects(store.compareAndSwap(scope, etag, { ...record, treeRootHash: "z".repeat(64) }), error => error.code === "ANCHOR_RECORD_INVALID");
    assert.equal(calls, 0);
  });
});

test("request timeout fails closed", async () => {
  await withFetch((_url, options) => new Promise((_resolve, reject) => {
    options.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  }), async () => {
    const store = new HttpCasAnchorStore({
      baseUrl: "https://anchor.example", bearerTokenProvider: () => "secret", timeoutMs: 1000,
    });
    await assert.rejects(store.readAnchor(scope), error => error.code === "ANCHOR_UNAVAILABLE");
  });
});

test("configuration rejects HTTP and credentials in URL", () => {
  assert.throws(() => new HttpCasAnchorStore({ baseUrl: "http://anchor.example", bearerTokenProvider: () => "secret" }));
  assert.throws(() => new HttpCasAnchorStore({ baseUrl: "https://user:pass@anchor.example", bearerTokenProvider: () => "secret" }));
});
