import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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

test("rejected HTTP status responses cancel their unread bodies", async () => {
  for (const [status, code] of [
    [302, "ANCHOR_REDIRECT_REJECTED"],
    [428, "ANCHOR_PRECONDITION_REQUIRED"],
    [503, "ANCHOR_HTTP_UNAVAILABLE"],
  ]) {
    let cancelled = false;
    await withFetch(async () => new Response(new ReadableStream({
      cancel() { cancelled = true; },
    }), {
      status,
      headers: status === 302 ? { location: "https://evil.example/" } : {},
    }), async () => {
      const store = new HttpCasAnchorStore({
        baseUrl: "https://anchor.example", bearerTokenProvider: () => "secret",
      });
      await assert.rejects(store.readAnchor(scope), error => error.code === code);
    });
    assert.equal(cancelled, true, `HTTP ${status} response body must be cancelled`);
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

test("CAS rejects invalid, non-UTC and impossible outbound timestamps before network", async () => {
  let calls = 0;
  await withFetch(async () => {
    calls += 1;
    return new Response(null, { status: 204, headers: { etag: '"anchor-v8"' } });
  }, async () => {
    const store = new HttpCasAnchorStore({
      baseUrl: "https://anchor.example", bearerTokenProvider: () => "secret",
    });
    for (const issuedAt of [
      "not-a-date",
      "2026-12-15T12:00:00+01:00",
      "2026-02-30T12:00:00Z",
      "2026-12-15T25:00:00Z",
    ]) {
      await assert.rejects(
        store.compareAndSwap(scope, etag, { ...record, treeSize: 8, issuedAt }),
        error => error.code === "ANCHOR_RECORD_INVALID",
      );
    }
    assert.equal(calls, 0);
  });
});

test("CAS accepts a valid fractional-second UTC timestamp", async () => {
  await withFetch(async () => new Response(null, {
    status: 204, headers: { etag: '"anchor-v8"' },
  }), async () => {
    const store = new HttpCasAnchorStore({
      baseUrl: "https://anchor.example", bearerTokenProvider: () => "secret",
    });
    assert.equal(await store.compareAndSwap(scope, etag, {
      ...record, treeSize: 8, issuedAt: "2026-12-15T12:00:00.123456Z",
    }), true);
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


test("successful CAS rejects an unchanged ETag", async () => {
  await withFetch(async () => new Response(null, { status: 204, headers: { etag } }), async () => {
    const store = new HttpCasAnchorStore({ baseUrl: "https://anchor.example", bearerTokenProvider: () => "secret" });
    await assert.rejects(
      store.compareAndSwap(scope, etag, { ...record, treeSize: 8, revision: 10 }),
      error => error.code === "ANCHOR_ETAG_NOT_ADVANCED",
    );
  });
});

test("two concurrent writers with the same ETag produce exactly one winner", async () => {
  let current = { ...record };
  let currentEtag = etag;
  await withFetch(async (_url, options) => {
    if (options.method === "GET") {
      return new Response(canonical(current), {
        status: 200, headers: { "content-type": "application/json", etag: currentEtag },
      });
    }
    assert.equal(options.method, "PUT");
    if (options.headers["If-Match"] !== currentEtag) return new Response(null, { status: 412 });
    current = JSON.parse(options.body);
    currentEtag = currentEtag === etag ? '"anchor-v8"' : '"anchor-v9"';
    return new Response(null, { status: 204, headers: { etag: currentEtag } });
  }, async () => {
    const store = new HttpCasAnchorStore({ baseUrl: "https://anchor.example", bearerTokenProvider: () => "secret" });
    const [left, right] = await Promise.all([
      store.compareAndSwap(scope, etag, { ...record, treeSize: 8, revision: 10 }),
      store.compareAndSwap(scope, etag, { ...record, treeSize: 9, revision: 11 }),
    ]);
    assert.deepEqual([left, right].sort(), [false, true]);
    const observed = await store.readAnchor(scope);
    assert.ok([8, 9].includes(observed.treeSize));
    assert.equal(observed.token, '"anchor-v8"');
  });
});

test("ambiguous committed PUT is reconciled by read without automatic retry", async () => {
  let current = { ...record };
  let currentEtag = etag;
  let putCalls = 0;
  await withFetch(async (_url, options) => {
    if (options.method === "GET") {
      return new Response(canonical(current), {
        status: 200, headers: { "content-type": "application/json", etag: currentEtag },
      });
    }
    putCalls += 1;
    assert.equal(options.headers["If-Match"], etag);
    current = JSON.parse(options.body);
    currentEtag = '"anchor-v8"';
    throw new Error("simulated connection loss after durable commit");
  }, async () => {
    const store = new HttpCasAnchorStore({ baseUrl: "https://anchor.example", bearerTokenProvider: () => "secret" });
    await assert.rejects(
      store.compareAndSwap(scope, etag, { ...record, treeSize: 8, revision: 10 }),
      error => error.code === "ANCHOR_UNAVAILABLE",
    );
    assert.equal(putCalls, 1, "client must not retry an ambiguous write");
    const observed = await store.readAnchor(scope);
    assert.equal(observed.treeSize, 8);
    assert.equal(observed.revision, 10);
    assert.equal(observed.token, '"anchor-v8"');
    assert.equal(putCalls, 1, "read reconciliation must not issue another write");
  });
});


test("invalid scope is rejected before resolving the bearer credential", async () => {
  let credentialLookups = 0;
  const store = new HttpCasAnchorStore({
    baseUrl: "https://anchor.example",
    bearerTokenProvider: () => { credentialLookups += 1; return "secret"; },
  });
  await assert.rejects(
    store.readAnchor(["MBREG1", "", "security-gate", "witness-a", "log-a"]),
    error => error.code === "ANCHOR_SCOPE_INVALID",
  );
  assert.equal(credentialLookups, 0);
});

test("invalid CAS token is rejected before resolving the bearer credential", async () => {
  let credentialLookups = 0;
  const store = new HttpCasAnchorStore({
    baseUrl: "https://anchor.example",
    bearerTokenProvider: () => { credentialLookups += 1; return "secret"; },
  });
  await assert.rejects(
    store.compareAndSwap(scope, "*", { ...record, treeSize: 8 }),
    error => error.code === "ANCHOR_TOKEN_INVALID",
  );
  assert.equal(credentialLookups, 0);
});


test("shared HTTP status contract fixtures are enforced", async () => {
  const fixturePath = new URL("../test-vectors/mbreg1-http-cas-status-v1.json", import.meta.url);
  const cases = JSON.parse(readFileSync(fixturePath, "utf8")).cases;
  for (const fixture of cases) {
    await withFetch(async () => new Response(null, { status: fixture.status }), async () => {
      const store = new HttpCasAnchorStore({
        baseUrl: "https://anchor.example", bearerTokenProvider: () => "secret",
      });
      if (fixture.method === "GET") {
        if (fixture.expected.kind === "missing") {
          assert.equal(await store.readAnchor(scope), null, fixture.id);
        } else {
          await assert.rejects(
            store.readAnchor(scope),
            error => error.code === fixture.expected.code,
            fixture.id,
          );
        }
      } else if (fixture.expected.kind === "conflict") {
        assert.equal(
          await store.compareAndSwap(scope, etag, { ...record, treeSize: 8, revision: 10 }),
          false,
          fixture.id,
        );
      } else {
        await assert.rejects(
          store.compareAndSwap(scope, etag, { ...record, treeSize: 8, revision: 10 }),
          error => error.code === fixture.expected.code,
          fixture.id,
        );
      }
    });
  }
});
