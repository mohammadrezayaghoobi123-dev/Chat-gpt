import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import vm from "node:vm";

for (const file of ["index.html", "multichain.html"]) {
  test("inline JavaScript parses in " + file, () => {
    const html = readFileSync(new URL("../" + file, import.meta.url), "utf8");
    const scripts = [...html.matchAll(/<script(?:\s+type="module")?>([\s\S]*?)<\/script>/gi)]
      .map(match => match[1])
      .filter(source => source.trim());
    assert.ok(scripts.length > 0, "expected at least one inline script");
    for (const source of scripts) {
      const result = spawnSync(process.execPath, ["--check", "--input-type=module"], {
        input: source,
        encoding: "utf8"
      });
      assert.equal(result.status, 0, result.stderr || "inline script syntax check failed");
    }
  });
}

test("Bitcoin recent transactions are fetched once and reused", () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const script = [...html.matchAll(/<script(?:\s+type="module")?>([\s\S]*?)<\/script>/gi)][0]?.[1] ?? "";
  assert.equal((script.match(/fetchWithTimeout\(base\+'\/txs'/g) ?? []).length, 1);
});

test("EVM balance rendering avoids floating-point conversion", () => {
  const html = readFileSync(new URL("../multichain.html", import.meta.url), "utf8");
  assert.match(html, /formatUnits\(BigInt\(bal\)\.toString\(\),18\)/);
  assert.doesNotMatch(html, /Number\(BigInt\(bal\)\)/);
});


test("multichain page imports its exact integer formatter as a browser module", () => {
  const html = readFileSync(new URL("../multichain.html", import.meta.url), "utf8");
  const scripts = [...html.matchAll(/<script(?:\\s+type="module")?>([\\s\\S]*?)<\\/script>/gi)];
  assert.equal(scripts.length, 1, "expected exactly one inline module script");
  assert.match(html, /<script type="module">/);
  assert.match(
    scripts[0][1],
    /import\\s+\\{\\s*formatUnits\\s*\\}\\s+from\\s+["']\\.\\/format-units\\.js["'];/,
    "the browser page must import the formatter it calls",
  );
});

test("EVM JSON-RPC calls use the bounded timeout wrapper", async () => {
  const html = readFileSync(new URL("../multichain.html", import.meta.url), "utf8");
    const script = [...html.matchAll(/<script(?:\s+type="module")?>([\s\S]*?)<\/script>/gi)][0]?.[1] ?? "";
  const helperStart = script.indexOf("async function fetchWithTimeout(");
  const metricStart = script.indexOf("function metric(", helperStart);
  const rpcStart = script.indexOf("function rpc(", metricStart);
  const scanStart = script.indexOf("async function scan(", rpcStart);
  assert.ok(helperStart >= 0 && metricStart > helperStart && rpcStart > metricStart && scanStart > rpcStart);
  const helper = script.slice(helperStart, metricStart);
  const rpcSource = script.slice(rpcStart, scanStart);
  const calls = [];
  let timeoutMs;
  const rpc = vm.runInNewContext(helper + "\n" + rpcSource + "\nrpc", {
    fetch: async (url, options = {}) => {
      assert.ok(options.signal, "RPC requests must carry an AbortSignal");
      assert.equal(options.signal.aborted, false);
      calls.push({ url, options });
      return { ok: true, json: async () => ({ result: "0x1" }) };
    },
    AbortController,
    setTimeout: (callback, delay) => { timeoutMs = delay; return setTimeout(callback, delay); },
    clearTimeout,
  });
  assert.equal(await rpc("https://rpc.example", "eth_blockNumber", []), "0x1");
  assert.equal(timeoutMs, 12_000);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://rpc.example");
  assert.equal(calls[0].options.method, "POST");
});
