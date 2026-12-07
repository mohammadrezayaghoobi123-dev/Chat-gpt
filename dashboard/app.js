export const dashboardModel = Object.freeze({
  mode: "read-only",
  currentArchitecture: {
    decisionDate: "2026-12-07",
    externalAgentRuntime: "optional-deferred",
    runtimeProfile: "no-active-openclaw",
    executorBoundary: "Tenant-scoped Executor Gateway inside Chat-gpt; bounded OrchestratorLedger consumer.",
    authority: "OrchestratorLedger owns Task state, Lease generation, and immutable Admission Receipt.",
    evidence: "Owner decision MB-DEC-009 preserves OpenClaw as optional/deferred; no active runtime or activation is established. PR #603 exact candidate head 6478307bb834cdd5ba3eeded0a782cd66db41984 remains branch-only, Draft, unmerged, undeployed."
  },
  snapshot: {
    date: "2026-12-04",
    ref: "Chat-gpt@c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b",
    sourceRefs: [
      "docs/architecture/2026-12-03-cross-repository-integration-boundary-audit.md",
      "docs/architecture/2026-12-03-dashboard-evidence-refresh.md",
      "docs/architecture/2026-12-04-review-workflow-integration-evidence.md"
    ],
    repositories: [
      { name: "Chat-gpt", ref: "c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b", evidence: "Dashboard baseline and cross-repository boundary audit." },
      { name: "Master_Brain", ref: "489d086d38f46165084c7b6c5bf918be83f9fa0a", evidence: "Main baseline remains unchanged. PR #2 current candidate HEAD fa99a5e6 remains a release blocker at 0/120 Production checklist items. PR #19 head 6efbaa38 is stacked on PR #2 and adds privacy-preserving auth/rate-limit audit events; its own CI, Quality Gate, and Organization Policy pass, but it does not resolve PR #2's Production gate." },
      { name: "Master-Brain-MCP-Hub", ref: "07c0a5c392a50fbd1b4adde93be033f406e76243", evidence: "Main baseline remains unchanged. Consolidated PR #58 head 76cce4d9 combines truthful keyword/hybrid search modes, cross-spawn 7.1.2, and the immutable Backend PR #19 integration workflow; exact Hub CI and PostgreSQL 16 integration pass. PR #55 records the unresolved semantic-search contract decision." },
    ],
    candidates: [
      { name: "Master_Brain PR #2", ref: "fa99a5e662d8c6d903296af4ee670beb4131df6a", status: "OPEN / DRAFT", evidence: "Runtime Build and Contract CI 47393252644, Quality Gate 47393252344, and PR Quality Checks 47393252322 pass; Root CI 47393252570 and Organization Policy 47393252340 fail closed at 0/120 Production checklist items." },
      { name: "Master_Brain PR #19", ref: "5befeb7d08cc9c268e8025b8ff49d2c649268453", status: "OPEN / DRAFT", evidence: "Stacked on Backend PR #2 head fa99a5e6; privacy-preserving auth/rate-limit rejection audit. Exact candidate Runtime CI 47403681842 (46/46), Root PR CI 47403690974, Quality Gate 47403691013, and Organization Policy 47403690912 pass; Production-readiness was skipped, not approved." },
      { name: "MCP Hub PR #54", ref: "7ec71e1538de83d657a9ef645892ec45c33a55f2", status: "CLOSED / SUPERSEDED / UNMERGED", evidence: "Historical exact-head Backend PR #19 integration proof; 47404379794 and Hub CI 47404379765 passed for BrainClient/PostgreSQL 16 only. Its integration workflow is included in consolidated PR #58; no tenant isolation or semantic retrieval is proven." },
      { name: "MCP Hub PR #55", ref: "82d6c64aeccdf892e1d52b852bfdacf22c027f75", status: "OPEN / DRAFT", evidence: "Source-pinned hostile review of semantic-search mismatch. Backend returns HTTP 501 SEMANTIC_SEARCH_UNAVAILABLE; PR #58 proposes keyword/hybrid-only contract narrowing but remains Draft pending explicit owner approval of this breaking change." },
      { name: "MCP Hub PR #58", ref: "76cce4d93e160a5c052b4a3106bc4616d10eb2e3", status: "OPEN / DRAFT", evidence: "Consolidates PR #54 integration workflow, PR #56 keyword/hybrid contract correction, and PR #57 cross-spawn 7.1.2 fix. Exact compare 8 ahead / 0 behind; Backend PR #19 immutable SHA 5befeb7d08cc9c268e8025b8ff49d2c649268453 was tested through the real Hub BrainClient/PostgreSQL 16 integration. Hub CI 47668996226 and pinned Backend integration 47668996236 pass. No SonarCloud check on this exact head; semantic contract change awaits owner approval." },
      { name: "Chat-gpt PR #572", ref: "04c191731ccc414ba913bb5759c0dfb051e02858", status: "OPEN / DRAFT", evidence: "Immutable Acceptance Contract reapplication; CI 47387996382 passes 220 Node / 314 Vitest; Full History Secret Scan 47387996472 passes (6,509 commits, no leaks)." },
      { name: "Chat-gpt PR #573", ref: "521c09a6209f0ca7dc3298e23ad88eeae1ee7bd0", status: "OPEN / DRAFT", evidence: "Purpose-bound signed completion evidence binding; CI 47389295163 passes 220 Node / 316 Vitest; Full History Secret Scan 47389295522 passes (6,522 commits, no leaks)." },
      { name: "Chat-gpt PR #575", ref: "5525cd44979b67fc42a3a74575f8a8181c4cd954", status: "OPEN / DRAFT", evidence: "Current Ledger-side signed membership-revocation fence head; Cloud Engineering Connector CI 47416102884 and Full History Secret Scan 47416102896 pass. TenantDirectory finalization and authenticated receipt verification remain absent from this branch." },
      { name: "Chat-gpt PR #576", ref: "99bfa267be2cd8f4bfa869d92fe4021095bfc70f", status: "OPEN / DRAFT", evidence: "Alternative integrated acceptance/evidence-verifier branch; diverges from PR #579 branch family at common base 6be14d42; do not merge both without file-level reconciliation." },
      { name: "Chat-gpt PR #577", ref: "a6aa8ae3a923ea64bfea5ad3e1c7cc4d25208d17", status: "OPEN / DRAFT", evidence: "TenantDirectory schema v10 immutable 30-second Reviewer authorization reservations; exact-head CI 47393294059 and Full History Secret Scan 47393294142 pass." },
      { name: "Chat-gpt PR #578", ref: "241be44d34dd8cb503e35a680ab0983f60719500", status: "CLOSED / SUPERSEDED / UNMERGED", evidence: "Original parallel branch diverged from PR #575 (24 ahead / 20 behind) and was replaced by PR #605, which rebases its work on the exact current #575 head. Do not merge this stale branch." },
      { name: "Chat-gpt PR #605", ref: "971f5b0216756d11b21d512471659a5b764119fa", status: "OPEN / DRAFT", evidence: "Rebased directly on PR #575 exact head 5525cd44979b67fc42a3a74575f8a8181c4cd954; 7 ahead / 0 behind. Adds TenantDirectory v11 append-only receipt finalization and bounded crash recovery. Exact-head CI passes 329/329 tests; SonarCloud, Gitleaks Allowlist Integrity 47709673580 passes, Full History Secret Scan 47709673688 passes, and Gitar review threads are resolved. Staging smoke is skipped; allowlist necessity remains UNKNOWN / NOT RUN. Global revocation scope beyond Reviewer leases remains unproven." },
      { name: "Chat-gpt PR #579", ref: "4f057d0274c15d90cec13b654d63b4654aebe0a3", status: "OPEN / DRAFT", evidence: "Corrected trusted evidence issuer binding; two no-mutation tests added; CI 47402578645 (220 Node / 320 Vitest) and Full History Secret Scan 47402578920 pass." },
      { name: "Chat-gpt PR #580", ref: "d473bec41e32dad24c18182de6a909c0aabed167", status: "CLOSED / SUPERSEDED", evidence: "Stale-base MCP tool PR closed after #579 advanced; rebased successor is PR #582." },
      { name: "Chat-gpt PR #582", ref: "2a20332b73f9b46d10405c145ab62ea9e74779ad", status: "OPEN / DRAFT", evidence: "Rebased authenticated MCP claim/submit tools on corrected #579 head; CI 47403015398 passes 224 Node / 320 Vitest; Full History Secret Scan 47403015488 passes (6,617 commits, no leaks)." }
    ],
    findings: [
      "Revocation integration: PR #578 is superseded by PR #605. PR #605 rebases the durable intent and signed Ledger fence onto #575 without force-push; its v11 finalization and crash-recovery tests pass on exact HEAD 971f5b0216756d11b21d512471659a5b764119fa (329/329). Full-history secret scan, Gitleaks allowlist integrity, SonarCloud, and Gitar pass; Staging smoke is skipped and allowlist necessity remains UNKNOWN / NOT RUN. Only Reviewer lease fencing is established; execution-start permits, Task Leases, reservations, and issued receipts remain outside proven revocation scope.",

      "Backend source and receiver-level test confirm Idempotency-Key is optional for POST /api/brain/entries; current PR #2 remains open and its release gates fail closed at 0/120.",
      "Hub PR #54 was closed unmerged as superseded by PR #58. Consolidated Hub PR #58 head 76cce4d93e160a5c052b4a3106bc4616d10eb2e3 pins Backend PR #19 head 5befeb7d08cc9c268e8025b8ff49d2c649268453, stacked on PR #2 head fa99a5e6; Hub CI 47668996226 and integration 47668996236 pass for the BrainClient/PostgreSQL 16 contract only. PR #55 retains the semantic mismatch decision record; no owner approval to narrow the public contract is recorded.",
      "Disputed capability mismatch: Hub tool schema and API contract advertise semantic search, while Backend returns HTTP 501 SEMANTIC_SEARCH_UNAVAILABLE. Hybrid is integration-tested; semantic is NOT ESTABLISHED. No contract or runtime change was authorized.",
      "Reviewer workflow dependency chain: #572 (head 04c19173) reapplies immutable Acceptance Contract; #573 (head 521c09a6) binds signed completion evidence; #577 (head a6aa8ae3) adds TenantDirectory schema v10 and immutable 30-second reservations; #579 (head 4f057d02) consumes reservations atomically with Reviewer JTI and Ledger state and aligns COMPLETION_EVIDENCE_TRUSTED_ISSUERS; #582 (head 2a20332b) exposes authenticated MCP claim/submit tools. The current base refs form the linear chain #572 -> #573 -> #577 -> #579 -> #582. All five remain OPEN/DRAFT/UNMERGED; exact-head CI and Full History Secret Scan pass for all five; no deployment. Revocation before reservation creation denies; revocation after issue does not retroactively revoke the 30-second capability.",
      "Owner decision accepted: preserve PRs #577/#579 30-second immutable Reviewer reservations as the normal authorization capability, while implementing immediate membership revocation separately. PR #578 was closed unmerged as superseded. PR #605 rebases the revocation intent and signed Ledger fence directly on PR #575 exact head 5525cd44979b67fc42a3a74575f8a8181c4cd954, adds TenantDirectory v11 receipt finalization and bounded crash recovery, and passes exact-head CI 329/329. The three historical Scheduler-fixture findings were resolved with exact commit/path/line/full-line Gitleaks exceptions; Full History Secret Scan and Gitleaks allowlist integrity now pass. SonarCloud and Gitar also pass. Allowlist necessity remains UNKNOWN / NOT RUN. Current Ledger fence still covers completion-review leases only; execution-start permits, Task Leases, reservations, and issued receipts remain outside proven revocation scope. Keep PR #605 Draft and unmerged.",
      "Task Admission, receiver-side Lease Fencing, and cross-system tenant identity remain NOT ESTABLISHED as live runtime capabilities. Owner decision MB-DEC-009 preserves OpenClaw as optional/deferred; the current deployment profile has no active OpenClaw runtime. The tenant-scoped Executor Gateway is an internal Chat-gpt Ledger consumer and remains branch-only.",
      "Prior Dashboard candidate head d3ae4050 (run 47400668685) passed a full-history scan: 6,604 commits, no leaks; merge-resolution coverage 191 covered / 190 eligible / 0 unsupported / 0 unscanned. Allowlist necessity remains UNKNOWN / NOT RUN; this historical result does not replace exact-head verification for later commits.",
      "Historical 2026-12-03/04 inventory: the account's OpenClaw fork had no verified Master_Brain Task/Lease adapter; its bundled gbrain extension targeted garrytan/gbrain, a separate project. MB-DEC-009 preserves OpenClaw as an optional/deferred adapter, but no active runtime, verified connection or Ledger authority is established."
    ]
  },
  production: { authorization: "NONE", state: "not-authorized" },
  statuses: {
    "implemented-source": { label: "Implemented in source", tone: "blue" },
    "source-test-supported": { label: "Source / test supported", tone: "cyan" },
    "not-established": { label: "Not established", tone: "amber" },
    "not-present": { label: "Not present in live inventory", tone: "red" },
    "unknown": { label: "Unknown", tone: "slate" },
    "not-authorized": { label: "Not authorized", tone: "red" }
  },
  modules: [
    { id: "brain-api", name: "BrainEntry API", layer: "Memory plane", owner: "Master_Brain Backend", status: "implemented-source", summary: "Canonical BrainEntry persistence and optional receiver-side idempotency extension exist in source.", boundary: "Backend owns BrainEntry persistence. Legacy /memory/* remains a separate data family; Idempotency-Key is optional on the canonical POST contract.", evidence: "Backend main 489d086; PR #2 head fa99a5e CI/Sonar pass but Production Gate remains fail-closed at 0/120; PR #19 head 5befeb7 CI passes stacked on #2; no release approval.", next: "Resolve tenant ownership and database-enforced isolation before multi-tenant exposure; the earlier README contradiction claim was withdrawn as unsupported." },
    { id: "mcp-hub", name: "MCP Hub", layer: "MCP edge plane", owner: "Master-Brain-MCP-Hub", status: "implemented-source", summary: "Typed BrainClient and explicit brain_observe tools exist; consolidated PR #58 proposes keyword/hybrid-only search and patches cross-spawn 7.1.2; no Reviewer workflow tool or approved API extension is present.", boundary: "The Hub API contract is limited to Brain Backend endpoints; the shared BRAIN_API_KEY is service authentication, not human Reviewer identity.", evidence: "PR #58 head 76cce4d passes Node 22/24/26, npm audit and pinned Backend PR #19 integration; SonarCloud was not present on this exact head. Semantic retrieval remains unsupported; the keyword/hybrid-only public-contract change awaits owner approval.", next: "Do not forward Reviewer workflow through the Hub until its API contract and owner approval explicitly include that service boundary." },
    { id: "worker", name: "Worker / Connector", layer: "Cloud connector plane", owner: "Chat-gpt", status: "implemented-source", summary: "Authenticated completion-review MCP tools exist in open Draft PR #582, rebased on corrected PR #579; they are not merged or deployed.", boundary: "MCP bearer access is service authentication, not human Reviewer identity; the Ledger still requires a signed Reviewer assertion and TenantDirectory reservation.", evidence: "PR #582 · head ed578fae · tests, Full History Gitleaks, allowlist integrity, and Sonar Quality Gate pass (1.5% duplication, 0 new issues); no deployment", next: "Verify live bindings and keys in isolated Staging only after the dependent stack is reviewed and merged in order." },
    { id: "orchestrator", name: "Orchestrator Ledger", layer: "Task and lease plane", owner: "Chat-gpt", status: "not-present", summary: "Ledger/TenantDirectory source has the #572/#573/#577/#579/#582 Reviewer reservation workflow; PR #575 adds the Ledger revocation fence and PR #605 rebases TenantDirectory finalization on that exact parent. The replacement remains Draft with incomplete global revocation scope. No live namespaces were established.", boundary: "Dashboard remains read-only. Candidate MCP write tools are unmerged and undeployed; no Task or Lease runtime authority is established.", evidence: "PR #577/#579/#582 exact-head CI, Gitleaks and Sonar pass; PR #575 head 5525cd4 is the exact parent of PR #605; PR #605 CI 329/329, Gitleaks Full History, allowlist integrity, SonarCloud and Gitar pass. Staging smoke is skipped, allowlist necessity is UNKNOWN, and global revocation scope is incomplete; Cloudflare runtime remains unestablished.", next: "Complete Ledger fencing for execution-start permits, Task Leases, reservations, and issued execution receipts; add the Worker-level revocation orchestration route and verify in isolated Staging before any activation." },
    { id: "outbox", name: "Outbox / Consumer v2", layer: "Delivery plane", owner: "Chat-gpt · Ledger/Consumer source", status: "source-test-supported", summary: "Generation-bound receipts, local settlement, and event-bound assertions are supported by source and focused tests.", boundary: "Local atomicity does not guarantee exactly-once provider delivery; a live Consumer runtime is not established.", evidence: "Boundary audit · §3.3 and §9", next: "Prove wake-up recovery, duplicate submission, and ambiguous provider-ack handling in Staging." },
    { id: "tra", name: "Trusted Reconciliation Authority", layer: "Proof and reconciliation plane", owner: "Governed service boundary", status: "not-established", summary: "Architecture and verifier work do not establish an independently trusted, live reconciliation authority.", boundary: "A valid signature is not proof that evidence is factually true.", evidence: "Boundary audit · §3.3 and §9", next: "Establish independent signer, evidence provenance, policy, coordinator boundary, and runtime invocation." },
    { id: "executor-gateway", name: "Tenant-Scoped Executor Gateway", layer: "Task execution boundary", owner: "Chat-gpt", status: "source-test-supported", summary: "A bounded per-worker HTTPS Gateway delegates scoped operations to OrchestratorLedger; PR #603 is branch-only.", boundary: "Ledger owns Task state, Lease generation, and Admission Receipt. The Gateway validates a narrow projection; external responses do not disclose the immutable receipt or private authorization fields. Optional runtimes may consume bounded claims through this Gateway but receive no Ledger authority.", evidence: "PR #603 · head 6478307bb834cdd5ba3eeded0a782cd66db41984 · Sonar, Gitleaks, OSV, Semgrep and tests pass; branch-only, no deployment", next: "Collect isolated Staging runtime-parity and end-to-end handoff evidence after dependency owners approve; no activation." },
    { id: "openclaw-runtime-adapter", name: "OpenClaw Runtime Adapter (optional, deferred)", layer: "Replaceable runtime adapter", owner: "Optional adapter boundary", status: "not-established", optional: true, summary: "Preserved under owner decision MB-DEC-009; not active, not operationally verified, and not required for core Master Brain workflows.", boundary: "Must consume Task/Identity/Capability/Lease/Result/Audit contracts through the Executor Gateway. It cannot own admission, Task state, Lease generation or settlement. No credentials or runtime activation are established.", evidence: "MB-DEC-009 · optional/deferred owner decision · operational state NOT_ESTABLISHED · no activation authorized", next: "Only activate after least-privilege identity, credential lifecycle, Lease fencing/renewal, cancellation, retry, crash recovery, result read-back, independent verification and audit tests. Do not restore bootstrap/watchdog assets automatically." },
    { id: "identity", name: "Cross-system Identity", layer: "Trust foundation", owner: "Shared contract — proposed, not approved", status: "not-established", summary: "TenantDirectory now has source-level versioned Reviewer reservation logic in open Draft PRs #577/#579; the Hub shared Backend token still does not establish a human principal or common tenant identity.", boundary: "The 30-second reservation is a bounded authorization snapshot. Immediate revocation is a separate approved protocol requiring Ledger fence commit plus authenticated receipt verification before finalization; neither live runtime membership authority nor end-to-end identity federation is established.", evidence: "Backend PR #17 tenant authorization ADR head 6e179cf CI/Sonar pass but remains Draft; PR #577/#579/#582 source workflow passes; no live runtime", next: "Resolve Backend tenant model, common issuer, policy ownership, key governance, revocation semantics, and service-owner approval before any live adapter." },
    { id: "runtime", name: "Live Runtime Parity", layer: "Operations plane", owner: "Cloudflare / service owners", status: "unknown", summary: "Source configuration, CI, health checks, and deployed runtime are separate evidence classes.", boundary: "No deployment or resource mutation is authorized by this dashboard.", evidence: "Boundary audit · §5", next: "Pin candidate artifacts and prove actual bindings, namespaces, smoke tests, monitoring, and rollback in Staging." }
  ],
  proofCycle: [
    { title: "Hypothesis", detail: "State the claim and its scope." },
    { title: "Counter-evidence", detail: "Search for contradictions and alternative explanations." },
    { title: "Falsification test", detail: "Define a test that could disprove the claim." },
    { title: "Reconciliation", detail: "Resolve conflicts without erasing provenance." },
    { title: "Decision record", detail: "Record outcome, confidence, and what would change it." }
  ],
  releaseGates: [
    { title: "Identity and ownership", state: "not-established", detail: "Draft v0.1 only: issuer, principal, tenant ownership, revocation, and service-owner approvals remain unresolved. Reviewer reservation source exists in open Draft PRs #577/#579 but does not establish common identity or live authority." },
    { title: "Versioned service contracts", state: "not-established", detail: "BrainEntry, Task Admission, Lease, Outbox, and executor contracts." },
    { title: "Isolated adapters", state: "unknown", detail: "No shared credentials or duplicate system-of-record ownership." },
    { title: "Staging failure semantics", state: "not-established", detail: "Replay, revocation, stale executor, lost acknowledgement, and rollback." },
    { title: "Production authorization", state: "not-authorized", detail: "Internal hostile-verification passes and exact-artifact acceptance are required; no independent human reviewer is a prerequisite." }
  ]
});

export function filterModules(query = "") {
  const needle = String(query).trim().toLowerCase();
  if (!needle) return [...dashboardModel.modules];
  return dashboardModel.modules.filter((module) =>
    [module.name, module.layer, module.owner, module.summary, module.boundary]
      .some((value) => value.toLowerCase().includes(needle))
  );
}

export function summarizeStatuses(modules = dashboardModel.modules) {
  return modules.reduce((summary, module) => {
    summary[module.status] = (summary[module.status] || 0) + 1;
    return summary;
  }, {});
}

export function scrollBehaviorFor(reducedMotion) {
  return reducedMotion ? "auto" : "smooth";
}

function currentScrollBehavior() {
  const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true;
  return scrollBehaviorFor(reducedMotion);
}

const $ = (selector) => document.querySelector(selector);
const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

function pill(status) {
  const meta = dashboardModel.statuses[status] || dashboardModel.statuses.unknown;
  return el("span", "status status--" + meta.tone, meta.label);
}

function moduleCard(module) {
  const card = el("article", "module-card");
  card.dataset.module = module.id;
  const top = el("div", "module-card__top");
  top.append(el("span", "eyebrow", module.layer), pill(module.status));
  card.append(top, el("h3", "", module.name), el("p", "module-card__summary", module.summary));
  card.append(el("div", "module-card__owner", "OWNER BOUNDARY · " + module.owner));
  card.append(el("p", "module-card__boundary", module.boundary));
  const footer = el("div", "module-card__footer");
  footer.append(el("span", "evidence-ref", module.evidence));
  const details = el("details", "module-detail");
  details.append(el("summary", "", "Next proof"), el("p", "", module.next));
  footer.append(details);
  card.append(footer);
  return card;
}

function heading(main, eyebrow, title, lead) {
  const section = el("section", "page-heading");
  section.append(el("p", "eyebrow", eyebrow), el("h1", "", title), el("p", "page-lede", lead));
  main.append(section);
}

function renderEvidenceSnapshot() {
  const section = el("section", "evidence-panel");
  section.append(el("h2", "panel-heading", "Evidence provenance · exact repository revisions"));
  section.append(el("p", "muted", "Pinned source references, not live telemetry. Each repository is evaluated at its own immutable commit."));
  const list = el("div", "evidence-list");
  for (const repository of dashboardModel.snapshot.repositories) {
    const row = el("article", "evidence-row");
    const meta = el("div", "evidence-row__meta");
    meta.append(el("h3", "", repository.name), el("code", "evidence-row__ref", repository.ref));
    row.append(meta, el("p", "evidence-row__detail", repository.evidence));
    list.append(row);
  }
  section.append(list);
  if (dashboardModel.snapshot.candidates?.length) {
    section.append(el("div", "panel-heading", "Candidate integration evidence · not merged"));
    const candidates = el("div", "evidence-list");
    for (const candidate of dashboardModel.snapshot.candidates) {
      const row = el("article", "evidence-row");
      const meta = el("div", "evidence-row__meta");
      meta.append(el("h3", "", candidate.name), el("code", "evidence-row__ref", candidate.ref), el("span", "status status--amber", candidate.status));
      row.append(meta, el("p", "evidence-row__detail", candidate.evidence));
      candidates.append(row);
    }
    section.append(candidates);
  }
  const warning = el("aside", "notice notice--warning");
  warning.append(
    el("strong", "", "Hostile review findings · unresolved"),
    el("p", "", dashboardModel.snapshot.findings.join(" "))
  );
  section.append(warning);
  return section;
}

function renderOverview() {
  const main = $("#view");
  main.replaceChildren();
  heading(main, "SYSTEM OVERVIEW / EVIDENCE SNAPSHOT", "One intelligence. Explicit boundaries.", "A read-only architecture console for Master Brain. Every status is tied to evidence; unknown is a valid result.");
  const counts = summarizeStatuses();
  const metrics = [
    ["Architecture modules", String(dashboardModel.modules.length), "tracked components"],
    ["Source-backed", String((counts["implemented-source"] || 0) + (counts["source-test-supported"] || 0)), "source/test, not runtime acceptance"],
    ["Not established", String(counts["not-established"] || 0), "proof still required"],
    ["Production", "NO-GO", "no authorization"]
  ];
  const strip = el("section", "metric-strip");
  for (const metric of metrics) {
    const card = el("article", "metric");
    card.append(el("span", "metric__label", metric[0]), el("strong", "metric__value", metric[1]), el("span", "metric__note", metric[2]));
    strip.append(card);
  }
  main.append(strip);

  const grid = el("section", "overview-grid");
  const architecture = el("article", "panel architecture-panel");
  architecture.append(el("div", "panel-heading", "Atomic system map"));
  architecture.append(el("p", "muted", "Independent domains connect through versioned contracts — not shared databases or credentials."));
  const core = el("div", "atomic-core");
  core.append(el("span", "atomic-core__orbit", "PROOF / RECONCILIATION · TARGET"), el("strong", "", "MASTER BRAIN"), el("small", "", "Strategic Intelligence · Evidence · Governance"));
  architecture.append(core);
  const atoms = el("div", "atom-grid");
  for (const module of dashboardModel.modules) {
    const atom = el("button", "atom", module.name);
    atom.type = "button";
    atom.dataset.focusModule = module.id;
    atom.append(pill(module.status));
    atoms.append(atom);
  }
  architecture.append(atoms);
  grid.append(architecture);

  const proof = el("article", "panel proof-panel");
  proof.append(el("div", "panel-heading", "Contradiction → Proof"));
  proof.append(el("p", "muted", "A claim advances only when counter-evidence and falsification conditions are recorded."));
  const cycle = el("ol", "proof-cycle");
  dashboardModel.proofCycle.forEach((stage, index) => {
    const item = el("li", "proof-step");
    item.append(el("span", "proof-step__index", String(index + 1).padStart(2, "0")));
    const copy = el("div");
    copy.append(el("strong", "", stage.title), el("p", "", stage.detail));
    item.append(copy);
    cycle.append(item);
  });
  proof.append(cycle);
  grid.append(proof);
  main.append(grid);
  main.append(renderEvidenceSnapshot());

  const section = el("section", "module-section");
  const title = el("div", "section-heading");
  title.append(el("div", "", "Tracked architecture modules"));
  const search = el("input", "module-search");
  search.type = "search";
  search.placeholder = "Filter modules or owners…";
  search.setAttribute("aria-label", "Filter architecture modules");
  title.append(search);
  section.append(title);
  const cards = el("div", "module-grid");
  const empty = el("p", "empty-state", "No modules match this filter.");
  empty.hidden = true;
  cards.append(...dashboardModel.modules.map(moduleCard));
  search.addEventListener("input", () => {
    cards.replaceChildren(...filterModules(search.value).map(moduleCard));
    empty.hidden = cards.childElementCount > 0;
  });
  section.append(cards, empty);
  main.append(section);
}

function renderArchitecture() {
  const main = $("#view");
  main.replaceChildren();
  heading(main, "01 / ATOMIC ARCHITECTURE", "Independent by design. Composable by contract.", "Each atom has one owner, one declared responsibility, an explicit trust boundary, and evidence that can be challenged.");
  const layers = [
    ["Control and cognition", "Strategic Intelligence decomposes work, routes specialist domains, and checks dependencies. Live runtime status is not established by this snapshot."],
    ["Domain islands", "General knowledge, industrial, economics and markets, accounting, and future research remain separately governed domains."],
    ["Proof plane", "Evidence, contradiction handling, falsification, reconciliation, provenance, and decision records."],
    ["Execution plane", "The tenant-scoped Executor Gateway is the internal Chat-gpt platform boundary over the Ledger; optional runtime adapters are separately authenticated Gateway clients and receive no Ledger authority. OpenClaw is preserved but deferred and inactive."],
    ["Atomic delivery", "Small changes, focused tests, internal hostile verification, provenance, rollback, and controlled release."]
  ];
  const stack = el("section", "layer-stack");
  layers.forEach((layer, index) => {
    const row = el("article", "layer-row");
    row.append(el("span", "layer-row__index", "L" + String(index + 1).padStart(2, "0")));
    const copy = el("div");
    copy.append(el("h2", "", layer[0]), el("p", "", layer[1]));
    row.append(copy);
    stack.append(row);
  });
  main.append(stack);
  const note = el("aside", "notice notice--warning");
  note.append(el("strong", "", "Current owner decision · MB-DEC-009 · 2026-12-07"), el("p", "", "OpenClaw is preserved as an optional, deferred runtime adapter; no active runtime or reliable access is established. The core product must operate without it. Any adapter must use the tenant-scoped Executor Gateway and shared Task/Identity/Capability/Lease/Result/Audit contracts; Task state, Lease generation and Admission Receipt remain Ledger-owned. This dashboard is read-only and does not authorize activation."));
  main.append(note);
}

function renderIntelligence() {
  const main = $("#view");
  main.replaceChildren();
  heading(main, "02 / INTELLIGENCE", "Strategic coordination without false authority.", "The target architecture coordinates models and domain islands. This page separates intended structure from proven runtime capability.");
  const items = [
    ["Strategic Intelligence & Cognition", "Decomposition, specialization, routing, dependency mapping, and evidence checks."],
    ["Multi-model reasoning", "Independent analysis paths, disagreement capture, and alternative explanations."],
    ["Domain islands", "General, industrial, economics and markets, accounting, and future domains."],
    ["Task orchestration", "Bounded execution tasks with explicit identity, tenant/project scope, Lease generation, and result acknowledgement."]
  ];
  const grid = el("div", "module-grid");
  items.forEach((item) => {
    const card = el("article", "module-card");
    card.append(el("span", "eyebrow", "COGNITION LAYER"), el("h3", "", item[0]), el("p", "module-card__summary", item[1]), el("p", "module-card__boundary", "Target architecture · runtime not established"), pill("not-established"));
    grid.append(card);
  });
  main.append(grid);
}

function renderProof() {
  const main = $("#view");
  main.replaceChildren();
  heading(main, "03 / PROOF & AUDIT", "No claim without a way to refute it.", "The dashboard never upgrades an assertion based on presentation, a green icon, or a valid signature alone.");
  const cycle = el("section", "proof-detail");
  dashboardModel.proofCycle.forEach((stage, index) => {
    const row = el("article", "proof-detail__row");
    row.append(el("span", "proof-step__index", String(index + 1).padStart(2, "0")));
    const copy = el("div");
    copy.append(el("h2", "", stage.title), el("p", "", stage.detail));
    row.append(copy);
    cycle.append(row);
  });
  main.append(cycle);
  const outcomes = [
    ["Supported", "Only within the tested scope; not universal truth.", "cyan"],
    ["Disputed", "Material counter-evidence remains unresolved.", "amber"],
    ["Rejected", "A stated falsification condition was met.", "red"],
    ["Unknown", "Evidence is missing, incomplete, stale, or not independently verified.", "slate"]
  ];
  const grid = el("section", "outcome-grid");
  outcomes.forEach((item) => {
    const card = el("article", "outcome-card");
    card.append(el("span", "status status--" + item[2], item[0]), el("p", "", item[1]));
    grid.append(card);
  });
  main.append(grid);
}

function renderOperations() {
  const main = $("#view");
  main.replaceChildren();
  heading(main, "04 / ENGINEERING OPERATIONS", "Atomic delivery. Governed release.", "CI, source, Staging, and Production are separate evidence classes. A successful test does not authorize deployment.");
  const gates = el("section", "gate-list");
  dashboardModel.releaseGates.forEach((gate) => {
    const row = el("article", "gate-row");
    const copy = el("div");
    copy.append(el("h2", "", gate.title), el("p", "", gate.detail));
    row.append(copy, pill(gate.state));
    gates.append(row);
  });
  main.append(gates);
  const note = el("aside", "notice notice--danger");
  note.append(el("strong", "", "Production authorization: NONE"), el("p", "", "This interface is read-only. It cannot deploy, merge, mutate secrets, create namespaces, or change live traffic."));
  main.append(note);
}

const views = {
  overview: renderOverview,
  architecture: renderArchitecture,
  intelligence: renderIntelligence,
  proof: renderProof,
  operations: renderOperations
};

function boot() {
  const nav = $("#primary-nav");
  const title = $("#current-view");
  nav.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-view]");
    if (!button || !views[button.dataset.view]) return;
    nav.querySelectorAll("button[data-view]").forEach((item) => {
      const active = item === button;
      item.classList.toggle("is-active", active);
      item.setAttribute("aria-current", active ? "page" : "false");
    });
    title.textContent = button.dataset.label;
    views[button.dataset.view]();
    window.scrollTo({ top: 0, behavior: currentScrollBehavior() });
  });
  $("#view").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-focus-module]");
    if (!button) return;
    const card = document.querySelector('[data-module="' + button.dataset.focusModule + '"]');
    card?.scrollIntoView({ behavior: currentScrollBehavior(), block: "center" });
    card?.classList.add("is-highlighted");
    window.setTimeout(() => card?.classList.remove("is-highlighted"), 1400);
  });
  renderOverview();
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot, { once: true });
  else boot();
}
