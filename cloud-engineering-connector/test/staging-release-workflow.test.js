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

test("Staging preflight reads settings and deployments without reading secret values", () => {
  assert.match(workflow, /workers\/scripts\/\$\{worker\}\/settings/);
  assert.match(workflow, /binding\.type === 'secret_text'/);
  assert.match(workflow, /secretValuesReadOrLogged: false/);
});

test("Cloudflare credentials are scoped only to preflight and deploy steps", () => {
  const jobEnv = workflow.match(/    env:\\n([\\s\\S]*?)    steps:/)?.[1] ?? "";
  assert.doesNotMatch(jobEnv, /CLOUDFLARE_API_TOKEN|CLOUDFLARE_ACCOUNT_ID/);

  const preflight = workflow.match(
    /- name: Verify current Staging prerequisites[\\s\\S]*?(?=\\n      - name:)/,
  )?.[0] ?? "";
  const deploy = workflow.match(
    /- name: Deploy the explicitly named Staging environment[\\s\\S]*?(?=\\n      - name:)/,
  )?.[0] ?? "";
  const dependencyInstall = workflow.match(
    /- name: Install locked connector dependencies[\\s\\S]*?(?=\\n      - name:)/,
  )?.[0] ?? "";
  const tests = workflow.match(
    /- name: Run connector and Durable Object tests[\\s\\S]*?(?=\\n      - name:)/,
  )?.[0] ?? "";

  for (const step of [preflight, deploy]) {
    assert.match(step, /CLOUDFLARE_API_TOKEN:\\s*\\$\\{\\{ secrets\\.CLOUDFLARE_API_TOKEN \\}\\}/);
    assert.match(step, /CLOUDFLARE_ACCOUNT_ID:\\s*\\$\\{\\{ secrets\\.CLOUDFLARE_ACCOUNT_ID \\}\\}/);
  }
  for (const step of [dependencyInstall, tests]) {
    assert.doesNotMatch(step, /CLOUDFLARE_API_TOKEN|CLOUDFLARE_ACCOUNT_ID/);
  }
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
