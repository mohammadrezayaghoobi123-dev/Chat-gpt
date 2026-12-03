import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dashboardModel, filterModules, summarizeStatuses } from "../app.js";

const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
const css = await readFile(new URL("../styles.css", import.meta.url), "utf8");

test("snapshot is read-only and provenance-pinned", () => {
  assert.equal(dashboardModel.mode, "read-only");
  assert.equal(dashboardModel.snapshot.date, "2026-12-03");
  assert.ok(dashboardModel.snapshot.sourceRefs.length >= 1);
  assert.equal(dashboardModel.production.authorization, "NONE");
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
