import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const fixtures = new URL("./fixtures/", import.meta.url);
const read = name => readFileSync(new URL(name, fixtures));
const gitBlobSha1 = bytes => createHash("sha1")
  .update(`blob ${bytes.length}\\0`, "utf8")
  .update(bytes)
  .digest("hex");

test("TBFW fixture and schema are byte-identical to pinned Master_Brain blobs", () => {
  const manifest = JSON.parse(read("mbreg1-tbfw-conformance-v1.source.json"));
  const fixtureBytes = read("mbreg1-tbfw-conformance-v1.json");
  const schemaBytes = read("mbreg1-tbfw-conformance-v1.schema.json");

  assert.equal(manifest.sourceCommit, "c09ed0846bf165a15375601c40562fe032940ce8");
  assert.equal(manifest.fixtureGitBlobSha, "ba13888706ed2e36233ffc1af6eb35a9b7f124c5");
  assert.equal(manifest.schemaGitBlobSha, "0962da43bc7a4d7407da5a778ef1dc0db49dfee9");
  assert.equal(gitBlobSha1(fixtureBytes), manifest.fixtureGitBlobSha);
  assert.equal(gitBlobSha1(schemaBytes), manifest.schemaGitBlobSha);

  const fixture = JSON.parse(fixtureBytes.toString("utf8"));
  assert.equal(fixture.fixtureId, "MBREG1-TBFW-CONFORMANCE-V1");
  assert.equal(fixture.vectorCount, 24);
  assert.equal(fixture.vectors.length, 24);
});
