import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildTopologyConformanceReport } from "../topology-conformance.js";

const connectorRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const repositoryRoot = dirname(connectorRoot);
const manifestPath = join(
  repositoryRoot,
  "docs/phase-02/topology_conformance_manifest_2026-12-21.json"
);
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const report = buildTopologyConformanceReport({ repositoryRoot, manifest });

process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
if (report.status === "BLOCKED") process.exitCode = 2;
