import test from "node:test";
import assert from "node:assert/strict";
import { dashboardModel, filterModules, summarizeStatuses } from "../app.js";

test("snapshot is read-only and provenance-pinned", () => {
  assert.equal(dashboardModel.mode, "read-only");
  assert.equal(dashboardModel.snapshot.date, "2026-12-03");
  assert.ok(dashboardModel.snapshot.sourceRefs.length >= 1);
  assert.equal(dashboardModel.production.authorization, "NONE");
});

test("unknown states are never promoted to success", () => {
  const values = Object.values(dashboardModel.statuses);
  assert.ok(values.includes("unknown"));
  assert.ok(values.includes("not-established"));
  assert.ok(!values.includes("pass"));
  assert.ok(!values.includes("success"));
});

test("filtering is case-insensitive and does not mutate source data", () => {
  const before = dashboardModel.modules.length;
  assert.ok(filterModules("openclaw").some((item) => item.id === "openclaw"));
  assert.ok(filterModules("BRAIN").some((item) => item.id === "brain-api"));
  assert.equal(filterModules("no-such-module").length, 0);
  assert.equal(dashboardModel.modules.length, before);
});

test("status summary counts each module exactly once", () => {
  const summary = summarizeStatuses();
  assert.equal(Object.values(summary).reduce((sum, count) => sum + count, 0), dashboardModel.modules.length);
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
