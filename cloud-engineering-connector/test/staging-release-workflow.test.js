import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const workflow = readFileSync(
  new URL("../../.github/workflows/connector-staging-release.yml", import.meta.url),
  "utf8",
);
const wranglerConfig = readFileSync(
  new URL("../wrangler.toml", import.meta.url),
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
  assert.match(workflow, /usesLegacyWriteControlBindingReference/);
  assert.doesNotMatch(workflow, /WRITE_CONTROL\\|WriteControl/);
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

test("Staging preflight classifies the live Durable Object binding and namespace contract", () => {
  assert.match(workflow, /workers\/durable_objects\/namespaces/);
  assert.match(workflow, /inspectStagingDurableObjectBindings/);
  assert.match(workflow, /durable_object_state=/);
  assert.match(workflow, /declarative-exports/);
  assert.match(workflow, /listNamespaces/);
});

test("Staging release verifies Durable Object bindings and SQLite namespace ownership after deployment", () => {
  const deployIndex = workflow.indexOf("name: Deploy the explicitly named Staging environment");
  const postDeployIndex = workflow.indexOf("name: Verify live Staging Durable Object bindings after deploy");
  assert.ok(postDeployIndex > deployIndex);
  assert.match(workflow, /assert\.equal\(plan\.state, 'existing'/);
  assert.match(workflow, /PRIOR_WRITE_CONTROL_NAMESPACE_ID/);
  assert.match(workflow, /assertStagingLegacyBindingPreserved/);
  assert.match(workflow, /New deployment ID/);
});

test("Cloudflare credentials for post-deploy verification are scoped to that step", () => {
  const lines = workflow.split(/\r?\n/);
  const start = lines.findIndex(line => line.trim() === "- name: Verify live Staging Durable Object bindings after deploy");
  assert.ok(start >= 0);
  let end = start + 1;
  while (end < lines.length && !/^      - name: /.test(lines[end])) end += 1;
  const step = lines.slice(start, end).join("\n");
  assert.ok(step.includes("CLOUDFLARE_API_TOKEN: " + "$" + "{{ secrets.CLOUDFLARE_API_TOKEN }}"));
  assert.ok(step.includes("CLOUDFLARE_ACCOUNT_ID: " + "$" + "{{ secrets.CLOUDFLARE_ACCOUNT_ID }}"));
});

test("legacy WriteControl storage is not deleted or migrated by this Staging release", () => {
  assert.doesNotMatch(wranglerConfig, /deleted_classes\s*=\s*\[[^\]]*\bWriteControl\b/);
  assert.doesNotMatch(wranglerConfig, /state\s*=\s*["']deleted["'][\s\S]*WriteControl/);
  assert.match(workflow, /Legacy WRITE_CONTROL binding and namespace preserved/);
  assert.match(workflow, /legacyBindingStillActive/);
  assert.match(workflow, /assertStagingLegacyBindingPreserved/);
});

test("legacy WriteControl source scan excludes the workflow-only contract validator", () => {
  assert.match(workflow, /entry\.name === 'staging-release-contract\.js'\) continue/);
});

test("live Durable Object namespace inventory is fully paginated and fails closed on incomplete metadata", () => {
  assert.match(workflow, /const listNamespaces = async/);
  assert.match(workflow, /info\.total_count/);
  assert.match(workflow, /info\.count, envelope\.result\.length/);
  assert.match(workflow, /namespace inventory changed during pagination/);
  assert.match(workflow, /100-page safety limit/);
});

test("missing Cloudflare Worker binding metadata cannot be treated as an empty first-install state", () => {
  assert.equal((workflow.match(/Array\.isArray\(settings\.bindings\)/g) || []).length, 2);
});

test("Staging uses declarative exports and retains the exact legacy WriteControl binding", () => {
  assert.match(wranglerConfig, /^\[env\.staging\.exports\.WriteControl\]$/m);
  assert.match(wranglerConfig, /^name = "WRITE_CONTROL"$/m);
  assert.match(wranglerConfig, /^class_name = "WriteControl"$/m);
  assert.doesNotMatch(wranglerConfig, /^\[\[env\.staging\.migrations\]\]$/m);
  assert.match(workflow, /usesLegacyWriteControlBindingReference/);
  assert.match(workflow, /the public Worker runtime must not reactivate the legacy WRITE_CONTROL request path/);
  assert.match(workflow, /assertStagingLegacyBindingPreserved/);
  assert.match(workflow, /PRIOR_WRITE_CONTROL_NAMESPACE_ID/);
});

test("Staging release validates declarative SQLite exports rather than obsolete migration tags", () => {
  assert.match(workflow, /plan\.lifecycle, 'declarative-exports'/);
  assert.match(workflow, /'KNOWLEDGE_STORE', 'KnowledgeStore', 'sqlite'/);
  assert.match(workflow, /'ORCHESTRATOR_LEDGER', 'OrchestratorLedger', 'sqlite'/);
  assert.match(workflow, /'TENANT_DIRECTORY', 'TenantDirectory', 'sqlite'/);
  assert.doesNotMatch(workflow, /migrationTag|durableObjectMigrations/);
});

test("Runtime guard looks for actual WRITE_CONTROL binding access, not class/export names", () => {
  assert.match(workflow, /WRITE_CONTROL request path/);
  assert.doesNotMatch(workflow, /WRITE_CONTROL\|WriteControl/);
});
