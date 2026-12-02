import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const workflow = readFileSync(
  new URL("../../.github/workflows/connector-staging-release.yml", import.meta.url),
  "utf8",
);

test("Staging release is manual-only and cannot run from a non-main ref", () => {
  assert.match(workflow, /^on:\n  workflow_dispatch:/m);
  assert.doesNotMatch(workflow, /^  pull_request:/m);
  assert.doesNotMatch(workflow, /^  push:/m);
  assert.match(workflow, /github\.ref == 'refs\/heads\/main'/);
});

test("Staging release requires an explicit positive confirmation and exact SHA", () => {
  assert.match(workflow, /confirm_staging_only:/);
  assert.match(workflow, /default: false/);
  assert.match(workflow, /inputs\.confirm_staging_only == true/);
  assert.match(workflow, /EXPECTED_MAIN_SHA/);
  assert.match(workflow, /process\.env\.EXPECTED_MAIN_SHA, process\.env\.GITHUB_SHA/);
});

test("Release job fails closed when Cloudflare credentials are absent", () => {
  assert.match(workflow, /secrets\.CLOUDFLARE_API_TOKEN/);
  assert.match(workflow, /secrets\.CLOUDFLARE_ACCOUNT_ID/);
  assert.match(workflow, /CLOUDFLARE_API_TOKEN is required/);
  assert.match(workflow, /CLOUDFLARE_ACCOUNT_ID/);
});

test("Workflow uses the dedicated Staging GitHub environment and fixed Staging Worker host", () => {
  assert.match(workflow, /environment:\s*cloudflare-staging/);
  assert.match(
    workflow,
    /https:\/\/chat-gpt111-staging\.mohammadrezayaghoobi123\.workers\.dev/,
  );
});

test("Staging preflight requires its current Bearer secret and pinned rate-limit namespace", () => {
  assert.match(workflow, /MCP_AUTH_TOKEN/);
  assert.match(workflow, /MCP_RATE_LIMITER/);
  assert.match(workflow, /78294164/);
  assert.match(workflow, /prior_version_id/);
});

test("Staging preflight records previous deployment and rejects used legacy WriteControl", () => {
  assert.match(workflow, /workers\/scripts\/\$\{worker\}\/deployments/);
  assert.match(workflow, /prior_deployment_id/);
  assert.match(workflow, /WRITE_CONTROL\|WriteControl/);
  assert.match(workflow, /manual rollback target/);
});

test("Staging release fails closed while the legacy WRITE_CONTROL binding remains live", () => {
  assert.match(workflow, /Legacy WRITE_CONTROL remains bound in live Staging/);
  assert.match(workflow, /assert\.equal\(\s*legacyWriteControl,\s*undefined/s);
  assert.match(workflow, /migration lineage must be reconciled/);
});

test("Staging preflight reads settings and deployments without reading secret values", () => {
  assert.match(workflow, /workers\/scripts\/\$\{worker\}\/settings/);
  assert.match(workflow, /binding\.type === 'secret_text'/);
  assert.match(workflow, /secretValuesReadOrLogged: false/);
});

test("Cloudflare credentials are scoped only to preflight and deploy steps", () => {
  const lines = workflow.split(/\r?\n/);
  const newline = String.fromCharCode(10);
  const jobEnvStart = lines.findIndex(line => line === "    env:");
  const jobStepsStart = lines.findIndex(line => line === "    steps:");
  assert.ok(jobEnvStart >= 0 && jobStepsStart > jobEnvStart);
  const jobEnv = lines.slice(jobEnvStart, jobStepsStart).join(newline);
  assert.doesNotMatch(jobEnv, /CLOUDFLARE_API_TOKEN|CLOUDFLARE_ACCOUNT_ID/);

  const getStep = (name) => {
    const start = lines.findIndex(line => line.trim() === `- name: ${name}`);
    assert.ok(start >= 0, `missing workflow step: ${name}`);
    let end = start + 1;
    while (end < lines.length && !/^      - name: /.test(lines[end])) end += 1;
    return lines.slice(start, end).join(newline);
  };

  const preflight = getStep("Verify current Staging prerequisites and record rollback target");
  const deploy = getStep("Deploy the explicitly named Staging environment");
  const dependencyInstall = getStep("Install locked connector dependencies");
  const tests = getStep("Run connector and Durable Object tests");

  for (const step of [preflight, deploy]) {
    assert.ok(step.includes("CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}"));
    assert.ok(step.includes("CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}"));
  }
  for (const step of [dependencyInstall, tests]) {
    assert.doesNotMatch(step, /CLOUDFLARE_API_TOKEN|CLOUDFLARE_ACCOUNT_ID/);
  }
});

test("Staging release audits the locked dependency graph before test and deploy", () => {
  const installIndex = workflow.indexOf("name: Install locked connector dependencies");
  const auditIndex = workflow.indexOf("name: Audit locked connector dependencies");
  const testsIndex = workflow.indexOf("name: Run connector and Durable Object tests");
  const deployIndex = workflow.indexOf("name: Deploy the explicitly named Staging environment");

  assert.ok(installIndex >= 0);
  assert.ok(auditIndex > installIndex);
  assert.ok(testsIndex > auditIndex);
  assert.ok(deployIndex > testsIndex);
  assert.match(workflow, /npm audit --audit-level=moderate/);
});

test("Staging preflight verifies the existing endpoint before installing or deploying", () => {
  const preflightIndex = workflow.indexOf("name: Verify current Staging endpoint before release");
  const installIndex = workflow.indexOf("name: Install locked connector dependencies");
  const deployIndex = workflow.indexOf("name: Deploy the explicitly named Staging environment");
  assert.ok(preflightIndex >= 0);
  assert.ok(installIndex > preflightIndex);
  assert.ok(deployIndex > installIndex);
  assert.match(workflow, /Existing Staging \/healthz must be healthy before release/);
  assert.match(workflow, /Existing Staging must enforce its configured Bearer authentication/);
  assert.match(workflow, /deliberately-invalid-staging-preflight/);
});

test("Legacy WRITE_CONTROL check scans runtime modules, not only Worker entrypoints", () => {
  assert.match(workflow, /readRuntimeSourceTree/);
  assert.match(workflow, /readdirSync\(directory, \{ withFileTypes: true \}\)/);
  assert.match(workflow, /\['\.js', '\.mjs', '\.ts'\]/);
  assert.match(workflow, /runtime source/);
});

test("Only the named Staging Wrangler environment can be deployed", () => {
  assert.match(workflow, /wrangler deploy --env staging --config wrangler\.toml/);
  assert.doesNotMatch(workflow, /wrangler deploy --env production/i);
  assert.doesNotMatch(workflow, /wrangler deploy --config wrangler\.toml\s*$/m);
});

test("Staging smoke test verifies health, security headers, and invalid-token denial", () => {
  assert.match(workflow, /STAGING_MCP_URL/);
  assert.match(workflow, /healthz/);
  assert.match(workflow, /www-authenticate/);
  assert.match(workflow, /assert\.equal\(denied\.status, 401\)/);
  assert.match(workflow, /deliberately-invalid-staging-probe/);
});

test("Workflow never logs credential values", () => {
  assert.match(workflow, /credentialValuesLogged: false/);
  assert.doesNotMatch(workflow, /echo\s+\$CLOUDFLARE_API_TOKEN/);
  assert.doesNotMatch(workflow, /console\.log\([^\n]*CLOUDFLARE_API_TOKEN/);
});
