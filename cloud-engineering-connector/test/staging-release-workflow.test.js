import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const workflow = readFileSync(
  new URL("../../.github/workflows/connector-staging-release.yml", import.meta.url),
  "utf8",
).replace(/\r\n/g, "\n");
const wrangler = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
const worker = readFileSync(new URL("../worker.js", import.meta.url), "utf8");
const contract = readFileSync(new URL("../staging-release-contract.js", import.meta.url), "utf8");

test("Staging release is manual-only, main-only, and never deploys Production", () => {
  assert.match(workflow, /^on:\n  workflow_dispatch:/m);
  assert.doesNotMatch(workflow, /^  pull_request:/m);
  assert.doesNotMatch(workflow, /^  push:/m);
  assert.match(workflow, /github\.ref == 'refs\/heads\/main'/);
  assert.match(workflow, /wrangler deploy --env staging --config wrangler\.toml/);
  assert.doesNotMatch(workflow, /wrangler deploy --env production/i);
  assert.doesNotMatch(workflow, /wrangler deploy --config wrangler\.toml\s*$/m);
});

test("Staging requires exact main SHA and explicit positive confirmation", () => {
  assert.match(workflow, /confirm_staging_only:/);
  assert.match(workflow, /default: false/);
  assert.match(workflow, /inputs\.confirm_staging_only == true/);
  assert.match(workflow, /EXPECTED_MAIN_SHA/);
  assert.match(workflow, /process\.env\.EXPECTED_MAIN_SHA, process\.env\.GITHUB_SHA/);
});

test("Cloudflare credentials are step-scoped and absent from install, test, and audit steps", () => {
  const lines = workflow.split(/\r?\n/);
  const jobEnvStart = lines.findIndex(line => line === "    env:");
  const jobStepsStart = lines.findIndex(line => line === "    steps:");
  assert.ok(jobEnvStart >= 0 && jobStepsStart > jobEnvStart);
  assert.doesNotMatch(lines.slice(jobEnvStart, jobStepsStart).join("\n"), /CLOUDFLARE_API_TOKEN|CLOUDFLARE_ACCOUNT_ID/);

  const getStep = name => {
    const start = lines.findIndex(line => line.trim() === "- name: " + name);
    assert.ok(start >= 0, "missing step " + name);
    let end = start + 1;
    while (end < lines.length && !/^      - name: /.test(lines[end])) end++;
    return lines.slice(start, end).join("\n");
  };
  const secretSteps = [
    "Verify current Staging prerequisites and record rollback target",
    "Deploy the explicitly named Staging environment",
    "Verify live Staging Durable Object bindings after deploy",
  ];
  for (const name of secretSteps) {
    const step = getStep(name);
    assert.match(step, /CLOUDFLARE_API_TOKEN: \$\{\{ secrets\.CLOUDFLARE_API_TOKEN \}\}/);
    assert.match(step, /CLOUDFLARE_ACCOUNT_ID: \$\{\{ secrets\.CLOUDFLARE_ACCOUNT_ID \}\}/);
  }
  for (const name of ["Install locked connector dependencies", "Audit locked connector dependencies", "Run connector and Durable Object tests", "Validate Worker syntax and both Wrangler configurations"]) {
    assert.doesNotMatch(getStep(name), /CLOUDFLARE_API_TOKEN|CLOUDFLARE_ACCOUNT_ID/);
  }
});

test("Preflight verifies authentication, rate limiting, full namespace inventory, and rollback target", () => {
  assert.match(workflow, /MCP_AUTH_TOKEN/);
  assert.match(workflow, /MCP_RATE_LIMITER/);
  assert.match(workflow, /STAGING_RATE_LIMIT_NAMESPACE/);
  assert.match(contract, /STAGING_RATE_LIMIT_NAMESPACE = "78294164"/);
  assert.match(workflow, /listNamespaces/);
  assert.match(workflow, /total_count/);
  assert.match(workflow, /prior_deployment_id/);
  assert.match(workflow, /prior_version_id/);
  assert.match(workflow, /manual rollback target/);
});

test("WriteControl must remain attached to its exact SQLite namespace", () => {
  assert.match(workflow, /assertStagingWriteControlPreserved/);
  assert.match(contract, /1d0f4257b609483eba4fc5fdb39ed781/);
  assert.match(workflow, /Legacy WRITE_CONTROL namespace retained:/);
  assert.match(wrangler, /name = "WRITE_CONTROL"[\s\S]*?class_name = "WriteControl"/);
  assert.match(wrangler, /\[env\.staging\.exports\.WriteControl\]/);
  assert.doesNotMatch(wrangler, /\[exports\.WriteControl\]/);
});

test("WriteControl class remains disconnected from the public Worker route", () => {
  assert.doesNotMatch(worker, /\benv\.WRITE_CONTROL\b|\bwriteControl\./);
  assert.match(workflow, /worker\.js/);
  assert.match(workflow, /readFileSync\(\x27\.\/worker\.js\x27/);
  assert.match(workflow, /assert\.doesNotMatch\(workerSource/);
  assert.doesNotMatch(workflow, /readRuntimeSourceTree/);
});

test("Production and Staging use declarative SQLite exports without migration arrays", () => {
  for (const name of ["KnowledgeStore", "OrchestratorLedger", "TenantDirectory"]) {
    assert.ok(wrangler.includes("[exports." + name + "]"));
    assert.ok(wrangler.includes("[env.staging.exports." + name + "]"));
  }
  assert.doesNotMatch(wrangler, /^\[\[(?:env\.staging\.)?migrations\]\]/m);
  assert.match(wrangler, /storage = "sqlite"/);
});

test("Pre-deploy health and invalid-Bearer check precede dependency install and deploy", () => {
  const preflightHealth = workflow.indexOf("name: Verify current Staging endpoint before release");
  const install = workflow.indexOf("name: Install locked connector dependencies");
  const deploy = workflow.indexOf("name: Deploy the explicitly named Staging environment");
  assert.ok(preflightHealth >= 0 && install > preflightHealth && deploy > install);
  assert.match(workflow, /Existing Staging \/healthz must be healthy before release/);
  assert.match(workflow, /deliberately-invalid-staging-preflight/);
});

test("Post-deploy verification proves all SQLite classes and unchanged WriteControl namespace", () => {
  const deploy = workflow.indexOf("name: Deploy the explicitly named Staging environment");
  const verify = workflow.indexOf("name: Verify live Staging Durable Object bindings after deploy");
  assert.ok(verify > deploy);
  assert.match(workflow, /assert\.equal\(plan\.state, 'existing'/);
  assert.match(workflow, /New deployment ID/);
  assert.match(workflow, /assertStagingWriteControlPreserved/);
  assert.match(workflow, /Active version ID:/);
});

test("Post-deploy smoke checks health, security headers, method contract, and invalid-token denial", () => {
  assert.match(workflow, /Verify Staging health and fail-closed MCP authentication/);
  assert.match(workflow, /healthz/);
  assert.match(workflow, /x-content-type-options/);
  assert.match(workflow, /assert\.equal\(getMcp\.status, 405\)/);
  assert.match(workflow, /assert\.equal\(denied\.status, 401\)/);
  assert.match(workflow, /www-authenticate/);
});

test("Credentials are never logged and no automatic rollback is claimed", () => {
  assert.match(workflow, /credentialValuesLogged: false/);
  assert.match(workflow, /secretValuesReadOrLogged: false/);
  assert.match(workflow, /manual rollback/);
  assert.match(workflow, /environment: cloudflare-staging/);
  assert.match(workflow, /STAGING_MCP_URL/);
  assert.doesNotMatch(workflow, /wrangler rollback|automatic rollback/i);
});

test("topology conformance gate blocks Staging release before credentialed preflight and deployment", () => {
  const gate = workflow.indexOf("name: Verify repository and live Staging topology conformance");
  const preflight = workflow.indexOf("name: Verify current Staging prerequisites and record rollback target");
  const deploy = workflow.indexOf("name: Deploy the explicitly named Staging environment");
  assert.ok(gate >= 0, "Staging release must run the topology conformance gate");
  assert.ok(gate < preflight && preflight < deploy, "Topology gate must run before credentials and deployment");
  assert.match(workflow.slice(gate, preflight), /run: npm run check:topology/);
});
