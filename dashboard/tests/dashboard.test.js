import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dashboardModel, filterModules, summarizeStatuses, scrollBehaviorFor } from "../app.js";

const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
const appSource = await readFile(new URL("../app.js", import.meta.url), "utf8");
const css = await readFile(new URL("../styles.css", import.meta.url), "utf8");
const workflow = await readFile(new URL("../../.github/workflows/dashboard-ci.yml", import.meta.url), "utf8");
const identityContract = await readFile(new URL("../../docs/architecture/MASTER_BRAIN_IDENTITY_OWNERSHIP_CONTRACT_DRAFT_V0.md", import.meta.url), "utf8");
const taskContract = await readFile(new URL("../../docs/architecture/MASTER_BRAIN_TASK_ADMISSION_EXECUTOR_LEASE_CONTRACT_DRAFT_V1.md", import.meta.url), "utf8");
const reviewerWorkflowEvidence = await readFile(new URL("../../docs/architecture/2026-12-04-review-workflow-integration-evidence.md", import.meta.url), "utf8");

test("snapshot is read-only and provenance-pinned", () => {
  assert.equal(dashboardModel.mode, "read-only");
  assert.equal(dashboardModel.snapshot.date, "2026-12-04");
  assert.ok(dashboardModel.snapshot.sourceRefs.length >= 1);
  assert.equal(dashboardModel.production.authorization, "NONE");
});

test("snapshot pins exact cross-repository revisions and preserves unresolved findings", () => {
  const refs = Object.fromEntries(dashboardModel.snapshot.repositories.map(({ name, ref }) => [name, ref]));
  assert.equal(refs["Chat-gpt"], "c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b");
  assert.equal(refs.Master_Brain, "489d086d38f46165084c7b6c5bf918be83f9fa0a");
  assert.equal(refs["Master-Brain-MCP-Hub"], "07c0a5c392a50fbd1b4adde93be033f406e76243");
  assert.deepEqual(Object.keys(refs).sort(), ["Chat-gpt", "Master-Brain-MCP-Hub", "Master_Brain"].sort());
  assert.ok(dashboardModel.snapshot.sourceRefs.includes("docs/architecture/2026-12-03-dashboard-evidence-refresh.md"));
  assert.match(dashboardModel.snapshot.findings.join(" "), /Idempotency-Key is optional/i);
  assert.match(dashboardModel.snapshot.findings.join(" "), /fa99a5e6/);
  assert.match(dashboardModel.snapshot.findings.join(" "), /0\/120/i);
  assert.match(dashboardModel.snapshot.findings.join(" "), /0\/120/i);
  assert.match(dashboardModel.snapshot.findings.join(" "), /6,604 commits/i);
  assert.match(dashboardModel.snapshot.findings.join(" "), /Allowlist necessity remains UNKNOWN \/ NOT RUN/i);
  assert.match(dashboardModel.snapshot.findings.join(" "), /garrytan\/gbrain/);
  assert.match(dashboardModel.snapshot.findings.join(" "), /no verified Master_Brain Task\/Lease adapter/i);
});

test("overview renders evidence provenance and unresolved hostile findings", () => {
  assert.match(appSource, /function renderEvidenceSnapshot\(\)/);
  assert.match(appSource, /evidence-panel/);
  assert.match(appSource, /dashboardModel\.snapshot\.findings/);
});

test("evidence provenance uses a semantic heading hierarchy", () => {
  assert.match(appSource, /el\("h2", "panel-heading", "Evidence provenance/);
  assert.match(appSource, /el\("h3", "", repository\.name\)/);
});

test("unknown states are never promoted to success", () => {
  const values = Object.keys(dashboardModel.statuses);
  assert.ok(values.includes("unknown"));
  assert.ok(values.includes("not-established"));
  assert.ok(!values.includes("pass"));
  assert.ok(!values.includes("success"));
});

test("filtering is case-insensitive and does not mutate source data", () => {
  const before = dashboardModel.modules.length;
  const optionalRuntime = filterModules("openclaw");
  assert.equal(optionalRuntime.length, 1);
  assert.equal(optionalRuntime[0].id, "openclaw-runtime-adapter");
  assert.equal(optionalRuntime[0].status, "not-established");
  assert.ok(filterModules("executor gateway").some((item) => item.id === "executor-gateway"));
  assert.ok(filterModules("BRAIN").some((item) => item.id === "brain-api"));
  assert.equal(filterModules("no-such-module").length, 0);
  assert.equal(dashboardModel.modules.length, before);
});

test("status summary counts each module exactly once", () => {
  const summary = summarizeStatuses();
  assert.equal(Object.values(summary).reduce((sum, count) => sum + count, 0), dashboardModel.modules.length);
});

test("current architecture preserves optional deferred OpenClaw and keeps Executor Gateway inside Chat-gpt", () => {
  const adapter = dashboardModel.modules.find((item) => item.id === "openclaw-runtime-adapter");
  assert.ok(adapter);
  assert.equal(adapter.optional, true);
  assert.equal(adapter.status, "not-established");
  const gateway = dashboardModel.modules.find((item) => item.id === "executor-gateway");
  assert.ok(gateway);
  assert.equal(gateway.owner, "Chat-gpt");
  assert.equal(gateway.status, "source-test-supported");
  assert.match(gateway.boundary, /Ledger owns/i);
  assert.match(gateway.boundary, /optional runtimes may consume bounded claims/i);
  assert.equal(dashboardModel.currentArchitecture.externalAgentRuntime, "optional-deferred");
  assert.equal(dashboardModel.currentArchitecture.runtimeProfile, "no-active-openclaw");
  assert.equal(dashboardModel.currentArchitecture.decisionDate, "2026-12-07");
  assert.match(identityContract, /Scope notice — 2026-12-07 \(MB-DEC-009\)/);
  assert.match(taskContract, /OpenClaw as an optional, deferred runtime adapter/i);
  assert.doesNotMatch(taskContract, /OpenClaw (?:receives|is an executor|executor boundary)/i);
});

test("every module has a unique id, owner, evidence, and controlled status", () => {
  const ids = dashboardModel.modules.map((item) => item.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const item of dashboardModel.modules) {
    assert.ok(item.owner);
    assert.ok(item.status in dashboardModel.statuses);
    assert.ok(item.evidence);
  }
});


test("candidate evidence pins exact Backend and Hub PR heads and exact-head CI", () => {
  const candidates = Object.fromEntries(dashboardModel.snapshot.candidates.map((item) => [item.name, item]));
  assert.equal(candidates["Master_Brain PR #2"].ref, "fa99a5e662d8c6d903296af4ee670beb4131df6a");
  assert.match(candidates["Master_Brain PR #2"].evidence, /47393252644/);
  assert.match(candidates["Master_Brain PR #2"].evidence, /0\/120/);
  assert.equal(candidates["Master_Brain PR #19"].ref, "5befeb7d08cc9c268e8025b8ff49d2c649268453");
  assert.equal(candidates["MCP Hub PR #58"].ref, "76cce4d93e160a5c052b4a3106bc4616d10eb2e3");
  assert.equal(candidates["MCP Hub PR #55"].ref, "82d6c64aeccdf892e1d52b852bfdacf22c027f75");
  assert.match(candidates["MCP Hub PR #58"].evidence, /5befeb7d08cc9c268e8025b8ff49d2c649268453/);
  assert.match(candidates["MCP Hub PR #58"].evidence, /47668996236/);
  assert.match(candidates["MCP Hub PR #58"].evidence, /BrainClient\/PostgreSQL 16/);
  assert.match(dashboardModel.snapshot.findings.join(" "), /SEMANTIC_SEARCH_UNAVAILABLE/);
});

test("release gate does not require an independent human reviewer", () => {
  const release = dashboardModel.releaseGates.find((item) => item.title === "Production authorization");
  assert.ok(release);
  assert.match(release.detail, /internal hostile-verification/i);
  assert.match(release.detail, /no independent human reviewer/i);
  assert.match(dashboardModel.snapshot.findings.join(" "), /Task Admission/);
});

test("HTML exposes keyboard navigation and a primary content landmark", () => {
  assert.match(html, /class="skip-link" href="#main-content"/);
  assert.match(html, /<main id="main-content"/);
  assert.match(html, /<nav id="primary-nav" aria-label="Primary navigation"/);
});

test("dashboard assets are local and do not require third-party font services", () => {
  assert.match(html, /href="\.\/styles\.css"/);
  assert.match(html, /src="\.\/app\.js"/);
  assert.doesNotMatch(html, /fonts\.googleapis\.com|fonts\.gstatic\.com/);
});

test("navigation controls are explicit buttons with accessible labels", () => {
  const nav = html.match(/<nav id="primary-nav"[\s\S]*?<\/nav>/)?.[0] || "";
  assert.ok(nav.length > 0);
  assert.equal((nav.match(/<button[^>]*type="button"[^>]*data-view=/g) || []).length, 5);
  assert.equal((nav.match(/aria-hidden="true"/g) || []).length, 5);
});

test("responsive and reduced-motion behavior is defined", () => {
  assert.match(css, /@media\s*\(max-width:\s*700px\)/);
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  assert.match(css, /:focus-visible/);
});


test("Outbox evidence is source/test-supported without implying live delivery", () => {
  const outbox = dashboardModel.modules.find((item) => item.id === "outbox");
  assert.ok(outbox);
  assert.equal(outbox.status, "source-test-supported");
  assert.match(outbox.boundary, /exactly-once provider delivery/i);
  assert.match(outbox.next, /wake-up recovery/i);
  assert.equal(summarizeStatuses()["source-test-supported"], 2);
});

test("reduced-motion preference disables scripted smooth scrolling", () => {
  assert.equal(scrollBehaviorFor(true), "auto");
  assert.equal(scrollBehaviorFor(false), "smooth");
});

test("workflow actions are pinned to immutable commit SHAs", () => {
  assert.match(workflow, /uses:\s*actions\/checkout@[a-f0-9]{40}/);
  assert.match(workflow, /uses:\s*actions\/setup-node@[a-f0-9]{40}/);
  assert.match(workflow, /persist-credentials:\s*false/);
});

test("skip-link and focus-visible rules are defined once", () => {
  assert.equal((css.match(/\.skip-link\s*\{/g) || []).length, 1);
  assert.equal((css.match(/:focus-visible\s*\{/g) || []).length, 1);
});


test("identity contract remains explicitly draft and non-authorizing", () => {
  assert.match(identityContract, /Status:\*\* PROPOSED — NOT APPROVED/);
  assert.match(identityContract, /Production authorization remains NONE/);
  assert.match(identityContract, /does not establish a mandatory tenant owner or database-enforced tenant isolation/i);
  assert.match(identityContract, /service credential possession only/i);
  assert.match(identityContract, /Required adversarial acceptance tests/);
  assert.match(identityContract, /Unresolved owner decisions — blockers/);
});

test("dashboard does not confuse Backend service token with user identity", () => {
  const identity = dashboardModel.modules.find((item) => item.id === "identity");
  assert.ok(identity);
  assert.equal(identity.status, "not-established");
  assert.match(identity.summary, /shared Backend token/i);
  assert.match(identity.boundary, /is established/i);
  assert.match(identity.next, /before any live adapter/i);
});


test("all architecture contract changes are included in both CI path filters", () => {
  const architectureGlob = "docs/architecture/**";
  const pushBlock = workflow.match(/push:[\s\S]*?pull_request:/)?.[0] || "";
  const pullRequestBlock = workflow.match(/pull_request:[\s\S]*?permissions:/)?.[0] || "";
  assert.ok(pushBlock.includes(architectureGlob));
  assert.ok(pullRequestBlock.includes(architectureGlob));
});

test("Task Admission and Lease contract remains draft, fail-closed, and non-authorizing", () => {
  assert.match(taskContract, /Status:\*\* PROPOSED — NOT APPROVED/);
  assert.match(taskContract, /Authority:\*\* NONE/);
  assert.match(taskContract, /monotonically increasing `lease_generation`/);
  assert.match(taskContract, /old lease generation/i);
  assert.match(taskContract, /Internal hostile verification protocol/);
  assert.match(taskContract, /No independent human reviewer is assumed or required/);
  assert.match(taskContract, /Production authorization remains \*\*NONE\*\*/);
});


test("Reviewer workflow candidates remain source-only and non-authorizing", () => {
  assert.equal(dashboardModel.snapshot.date, "2026-12-04");
  assert.ok(dashboardModel.snapshot.sourceRefs.includes("docs/architecture/2026-12-04-review-workflow-integration-evidence.md"));
  const worker = dashboardModel.modules.find((item) => item.id === "worker");
  const ledger = dashboardModel.modules.find((item) => item.id === "orchestrator");
  const identity = dashboardModel.modules.find((item) => item.id === "identity");
  assert.equal(ledger.status, "not-present");
  assert.equal(identity.status, "not-established");
  assert.match(worker.summary, /open Draft PR #582/);
  assert.match(ledger.summary, /#572\/#573\/#577\/#579/);
  assert.match(identity.boundary, /separate approved protocol requiring Ledger fence commit/);
  assert.match(dashboardModel.snapshot.findings.join(" "), /#577.*#579.*#582/);
  assert.match(reviewerWorkflowEvidence, /OPEN \/ DRAFT \/ UNMERGED/);
  assert.match(reviewerWorkflowEvidence, /Production authorization remains \*\*NONE\*\*/);
});

test("Reviewer workflow dependency chain pins its actual parent PR heads", () => {
  const candidates = Object.fromEntries(dashboardModel.snapshot.candidates.map(item => [item.name, item]));
  assert.equal(candidates["Chat-gpt PR #572"].ref, "04c191731ccc414ba913bb5759c0dfb051e02858");
  assert.equal(candidates["Chat-gpt PR #573"].ref, "521c09a6209f0ca7dc3298e23ad88eeae1ee7bd0");
  assert.equal(candidates["Chat-gpt PR #577"].ref, "a6aa8ae3a923ea64bfea5ad3e1c7cc4d25208d17");
  assert.equal(candidates["Chat-gpt PR #579"].ref, "4f057d0274c15d90cec13b654d63b4654aebe0a3");
  assert.equal(candidates["Chat-gpt PR #582"].ref, "2a20332b73f9b46d10405c145ab62ea9e74779ad");
  const findings = dashboardModel.snapshot.findings.join(" ");
  assert.match(findings, /#572.*#573.*#577.*#579.*#582/);
  assert.match(findings, /OPEN\/DRAFT\/UNMERGED/);
});

test("owner-approved revocation policy keeps 30-second reservations and immediate revocation separate", () => {
  const snapshot = dashboardModel.snapshot.findings.join(" ");
  assert.match(snapshot, /preserve PRs #577\/#579 30-second immutable Reviewer reservations/);
  assert.match(snapshot, /PR #605 rebases the durable intent/);
  const candidates = Object.fromEntries(dashboardModel.snapshot.candidates.map(item => [item.name, item]));
  assert.equal(candidates["Chat-gpt PR #575"].ref, "5525cd44979b67fc42a3a74575f8a8181c4cd954");
  assert.equal(candidates["Chat-gpt PR #578"].ref, "241be44d34dd8cb503e35a680ab0983f60719500");
  assert.equal(candidates["Chat-gpt PR #605"].ref, "971f5b0216756d11b21d512471659a5b764119fa");
  assert.equal(candidates["Chat-gpt PR #578"].status, "CLOSED / SUPERSEDED / UNMERGED");
  assert.match(candidates["Chat-gpt PR #605"].evidence, /7 ahead \/ 0 behind/);
  assert.match(snapshot, /329\/329/);
  assert.match(snapshot, /Full-history secret scan, Gitleaks allowlist integrity, SonarCloud, and Gitar pass/);
  assert.match(snapshot, /execution-start permits, Task Leases, reservations, and issued receipts remain outside proven revocation scope/);
  assert.match(reviewerWorkflowEvidence, /Owner decision: bounded reservation plus independent immediate revocation/);
  assert.match(reviewerWorkflowEvidence, /complementary/);
});

test("Backend PR #2 and consolidated Hub PR #58 evidence pins are not conflated", () => {
  const backend = dashboardModel.snapshot.candidates.find((item) => item.name === "Master_Brain PR #2");
  const backendAudit = dashboardModel.snapshot.candidates.find((item) => item.name === "Master_Brain PR #19");
  const hub = dashboardModel.snapshot.candidates.find((item) => item.name === "MCP Hub PR #58");
  const supersededHub = dashboardModel.snapshot.candidates.find((item) => item.name === "MCP Hub PR #54");
  const semanticReview = dashboardModel.snapshot.candidates.find((item) => item.name === "MCP Hub PR #55");
  assert.equal(backend.ref, "fa99a5e662d8c6d903296af4ee670beb4131df6a");
  assert.equal(backendAudit.ref, "5befeb7d08cc9c268e8025b8ff49d2c649268453");
  assert.equal(hub.ref, "76cce4d93e160a5c052b4a3106bc4616d10eb2e3");
  assert.equal(supersededHub.status, "CLOSED / SUPERSEDED / UNMERGED");
  assert.equal(semanticReview.ref, "82d6c64aeccdf892e1d52b852bfdacf22c027f75");
  assert.match(hub.evidence, /BrainClient\/PostgreSQL 16/);
  assert.match(hub.evidence, /8 ahead \/ 0 behind/);
  assert.match(reviewerWorkflowEvidence, /does not prove tenant isolation/);
});

test("current architecture evidence pins the exact current Executor candidate", () => {
  const currentHead = "a74f12f7103406afead5cb3bde10dbcc791efc61";
  assert.match(dashboardModel.currentArchitecture.evidence, new RegExp(currentHead));
  const gateway = dashboardModel.modules.find((item) => item.id === "executor-gateway");
  assert.ok(gateway);
  assert.match(gateway.evidence, new RegExp(currentHead));
});
