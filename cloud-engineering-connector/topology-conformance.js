import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

const CONFIG_ROOT = "cloud-engineering-connector";

function parseRecords(toml, wantedSection) {
  const records = [];
  let section = null;
  let current = null;

  const flush = () => {
    if (section === wantedSection && current) records.push(current);
    current = null;
  };

  for (const rawLine of toml.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    const header = /^\[([^\]]+)\]$/.exec(line);
    const arrayHeader = /^\[\[([^\]]+)\]\]$/.exec(line);
    if (header || arrayHeader) {
      flush();
      section = (arrayHeader ?? header)[1];
      current = section === wantedSection ? {} : null;
      continue;
    }

    if (section !== wantedSection || !current) continue;
    const pair = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(line);
    if (!pair) continue;
    const [, key, rawValue] = pair;
    const value = rawValue.trim();
    if (value.startsWith('"') && value.endsWith('"')) {
      current[key] = value.slice(1, -1);
    } else if (value.startsWith("[") && value.endsWith("]")) {
      try {
        current[key] = JSON.parse(value);
      } catch {
        current[key] = value;
      }
    }
  }
  flush();
  return records;
}

function topLevelName(toml) {
  const topLevel = toml.split(/^\s*\[/m, 1)[0];
  const match = /^name\s*=\s*"([^"]+)"/m.exec(topLevel);
  if (!match) throw new Error("Wrangler root config has no top-level Worker name");
  return match[1];
}

function stagingName(toml, rootName) {
  const explicit = parseRecords(toml, "env.staging")[0]?.name;
  return explicit ?? `${rootName}-staging`;
}

function environmentGraph(toml, environment) {
  const rootName = topLevelName(toml);
  const staging = environment === "staging";
  const prefix = staging ? "env.staging." : "";
  const name = staging ? stagingName(toml, rootName) : rootName;

  const durableObjects = parseRecords(toml, `${prefix}durable_objects.bindings`)
    .map(({ name: bindingName, class_name: className, script_name: scriptName }) => ({
      name: bindingName,
      className,
      ...(scriptName ? { scriptName } : {})
    }));

  const services = parseRecords(toml, `${prefix}services`)
    .map(({ binding, service }) => ({ binding, service }));

  const migrations = parseRecords(toml, `${prefix}migrations`)
    .map(({ tag, new_sqlite_classes: newSqliteClasses = [] }) => ({ tag, newSqliteClasses }));

  return { name, durableObjects, services, migrations };
}

function difference(expected, observed) {
  const observedSet = new Set(observed);
  return expected.filter((item) => !observedSet.has(item)).sort();
}

export function buildTopologyConformanceReport({ repositoryRoot, manifest }) {
  const sourceMismatches = [];
  const workers = manifest?.sourceGraph?.workers;

  if (!Array.isArray(workers) || workers.length !== 5) {
    sourceMismatches.push("Canonical source graph must declare exactly five Wrangler Workers");
  } else {
    for (const worker of workers) {
      try {
        const toml = readFileSync(join(repositoryRoot, CONFIG_ROOT, worker.config), "utf8");
        for (const environment of ["root", "staging"]) {
          const actual = environmentGraph(toml, environment);
          const expected = worker[environment];
          if (!isDeepStrictEqual(actual, expected)) {
            sourceMismatches.push(
              `${worker.id} ${environment} graph differs from Wrangler: expected ${expected?.name}, observed ${actual.name}`
            );
          }
        }
      } catch (error) {
        sourceMismatches.push(`${worker.id} config could not be verified: ${error.message}`);
      }
    }
  }

  const live = manifest.liveStagingObservation;
  const observedAt = manifest?.evidence?.observedAt;
  const maxAgeDays = manifest?.evidence?.maxAgeDays ?? 1;
  const todayUtc = new Date().toISOString().slice(0, 10);
  const observedDate = /^\d{4}-\d{2}-\d{2}$/.test(observedAt ?? "")
    ? Date.parse(`${observedAt}T00:00:00Z`)
    : Number.NaN;
  const todayDate = Date.parse(`${todayUtc}T00:00:00Z`);
  const evidenceAgeDays = Number.isFinite(observedDate)
    ? Math.floor((todayDate - observedDate) / 86_400_000)
    : null;
  const freshnessPolicyValid = Number.isInteger(maxAgeDays) && maxAgeDays >= 0;
  const missingWorkers = difference(live.expectedWorkerScripts, live.observedWorkerScripts);
  const missingDurableObjectClasses = difference(
    live.expectedDurableObjectClasses,
    live.observedDurableObjectClasses
  );
  const unobservableServiceBindings = [...(live.unobservableServiceBindings ?? [])].sort();
  const missingServiceBindings = difference(
    live.expectedServiceBindings,
    [...live.observedServiceBindings, ...unobservableServiceBindings]
  );

  const blockers = [];
  if (!freshnessPolicyValid) {
    blockers.push({ code: "LIVE_INVENTORY_FRESHNESS_POLICY_INVALID", count: 1 });
  } else if (evidenceAgeDays === null) {
    blockers.push({ code: "LIVE_INVENTORY_TIMESTAMP_INVALID", count: 1 });
  } else if (evidenceAgeDays > maxAgeDays) {
    blockers.push({ code: "LIVE_INVENTORY_STALE", count: 1 });
  } else if (evidenceAgeDays < -1) {
    blockers.push({ code: "LIVE_INVENTORY_FUTURE_DATED", count: 1 });
  }
  if (sourceMismatches.length) {
    blockers.push({ code: "SOURCE_GRAPH_DRIFT", count: sourceMismatches.length });
  }
  if (missingWorkers.length) {
    blockers.push({ code: "MISSING_STAGING_WORKERS", count: missingWorkers.length });
  }
  if (missingDurableObjectClasses.length) {
    blockers.push({ code: "MISSING_STAGING_DURABLE_OBJECT_CLASSES", count: missingDurableObjectClasses.length });
  }
  if (missingServiceBindings.length) {
    blockers.push({ code: "MISSING_STAGING_SERVICE_BINDINGS", count: missingServiceBindings.length });
  }
  if (unobservableServiceBindings.length) {
    blockers.push({ code: "UNOBSERVABLE_STAGING_SERVICE_BINDINGS", count: unobservableServiceBindings.length });
  }
  if (manifest.evidence.accountIdentity !== "INDEPENDENTLY_VERIFIED") {
    blockers.push({ code: "ACCOUNT_IDENTITY_NOT_INDEPENDENTLY_VERIFIED", count: 1 });
  }

  return {
    status: blockers.length ? "BLOCKED" : "TOPOLOGY_CONFORMANT",
    sourceGraphConformant: sourceMismatches.length === 0,
    topologyConformant: blockers.length === 0,
    deploymentAuthorized: false,
    evidenceObservedAt: observedAt,
    evidenceAgeDays,
    sourceMismatches,
    liveGaps: {
      missingWorkers,
      missingDurableObjectClasses,
      missingServiceBindings,
      unobservableServiceBindings
    },
    blockers
  };
}
