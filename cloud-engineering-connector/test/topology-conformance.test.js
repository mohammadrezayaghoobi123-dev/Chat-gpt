import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { buildTopologyConformanceReport } from "../topology-conformance.js";

const connectorDirectory = dirname(dirname(fileURLToPath(import.meta.url)));
const repositoryRoot = dirname(connectorDirectory);
const manifest = JSON.parse(readFileSync(
  join(repositoryRoot, "docs/phase-02/topology_conformance_manifest_2026-12-21.json"),
  "utf8"
));

test("topology conformance matches the canonical source graph to all five Wrangler configurations", () => {
  const report = buildTopologyConformanceReport({ repositoryRoot, manifest });
  assert.deepEqual(report.sourceMismatches, []);
  assert.match(manifest.sourceBaseline.commitPrefix, /^[a-f0-9]{7,12}$/);
  assert.equal(manifest.sourceBaseline.commit, undefined);
});

test("topology release gate blocks on missing live Staging Workers, namespaces, and service edges", () => {
  const report = buildTopologyConformanceReport({ repositoryRoot, manifest });
  assert.equal(report.status, "BLOCKED");
  assert.equal(report.topologyConformant, false);
  assert.equal(report.deploymentAuthorized, false);
  assert.deepEqual(report.liveGaps.missingWorkers, [
    "chat-gpt111-admission-signer-staging",
    "chat-gpt111-staging-platform-admission-directory-signer",
    "chat-gpt111-staging-platform-admission-scheduler",
    "master-brain-platform-admission-signer-staging"
  ]);
  assert.deepEqual(report.liveGaps.missingDurableObjectClasses, [
    "AdmissionIntentQueue",
    "AdmissionIssuanceRegistry",
    "KnowledgeStore",
    "OrchestratorLedger",
    "TenantDirectory",
    "TenantRegistry"
  ]);
  assert.equal(report.liveGaps.missingServiceBindings.length, 2);
  assert.equal(report.liveGaps.unobservableServiceBindings.length, 2);
  assert.ok(report.blockers.some((item) => item.code === "ACCOUNT_IDENTITY_NOT_INDEPENDENTLY_VERIFIED"));
});

test("topology gate detects drift between a Wrangler Worker name and the canonical manifest", () => {
  const driftedManifest = structuredClone(manifest);
  driftedManifest.sourceGraph.workers[0].staging.name = "unexpected-staging-worker";
  const report = buildTopologyConformanceReport({ repositoryRoot, manifest: driftedManifest });
  assert.ok(report.sourceMismatches.some((item) => item.includes("unexpected-staging-worker")));
  assert.equal(report.status, "BLOCKED");
});

test("topology CLI exits with a blocking status and emits a machine-readable report", () => {
  const result = spawnSync(process.execPath, ["scripts/check-topology-conformance.js"], {
    cwd: connectorDirectory,
    encoding: "utf8"
  });
  assert.equal(result.status, 2, result.stderr || result.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(report.status, "BLOCKED");
  assert.equal(report.deploymentAuthorized, false);
});

test("topology gate blocks a live inventory snapshot older than its one-day freshness window", () => {
  const staleManifest = structuredClone(manifest);
  staleManifest.evidence.observedAt = "2026-12-18";
  const report = buildTopologyConformanceReport({ repositoryRoot, manifest: staleManifest });
  assert.ok(report.blockers.some((item) => item.code === "LIVE_INVENTORY_STALE"));
  assert.equal(report.topologyConformant, false);
});
