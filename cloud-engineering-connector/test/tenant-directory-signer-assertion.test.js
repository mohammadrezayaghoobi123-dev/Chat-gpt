import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createTenantDirectorySignerAssertion,
  verifyTenantDirectorySignerAssertion,
} from "../identity/tenant-directory-signer-assertion.js";

const KEY_ID = "tenant-directory-v1";
const KEY = "a".repeat(64);
const KEY_SET = JSON.stringify({ [KEY_ID]: KEY });
const KEY_POLICY = JSON.stringify({ activeKeyId: KEY_ID, verifyOnlyUntil: {} });

function expected(nowMs = Date.now()) {
  return {
    operation: "issueTaskAdmissionGrant",
    tenantId: "tenant-admission-test",
    keyId: KEY_ID,
    projectId: "project-admission-test",
    taskId: "task-admission-test",
    startReservationId: null,
    requestDigest: "b".repeat(64),
    messageDigest: "c".repeat(64),
    nowMs,
  };
}

describe("TenantDirectory task-admission signing assertion", () => {
  it("authenticates a task-bound admission envelope for the Ledger audience", async () => {
    const input = expected();
    const token = await createTenantDirectorySignerAssertion(
      KEY_SET, KEY_ID, input, KEY_POLICY,
    );
    const verified = await verifyTenantDirectorySignerAssertion(
      KEY_SET, token, input, KEY_POLICY,
    );

    assert.equal(verified.operation, "issueTaskAdmissionGrant");
    assert.equal(verified.tenantId, input.tenantId);
    assert.equal(verified.projectId, input.projectId);
    assert.equal(verified.taskId, input.taskId);
    assert.equal(verified.requestDigest, input.requestDigest);
    assert.equal(verified.messageDigest, input.messageDigest);
    assert.match(verified.jti, /^tds-/);
    assert.ok(verified.expiresAt > verified.issuedAt);
  });

  it("rejects tenant, project, task, request-digest, and message-digest substitution", async () => {
    const input = expected();
    const token = await createTenantDirectorySignerAssertion(
      KEY_SET, KEY_ID, input, KEY_POLICY,
    );
    const substitutions = [
      { tenantId: "tenant-foreign" },
      { projectId: "project-foreign" },
      { taskId: "task-foreign" },
      { requestDigest: "d".repeat(64) },
      { messageDigest: "e".repeat(64) },
    ];

    for (const substitution of substitutions) {
      await assert.rejects(
        verifyTenantDirectorySignerAssertion(
          KEY_SET, token, { ...input, ...substitution }, KEY_POLICY,
        ),
      );
    }
  });

  it("rejects use of the task-admission operation without an exact project/task scope", async () => {
    const invalid = [
      { projectId: null },
      { taskId: null },
      { startReservationId: "unexpected-start-reservation" },
      { requestDigest: null },
      { messageDigest: null },
    ];

    for (const substitution of invalid) {
      await assert.rejects(
        createTenantDirectorySignerAssertion(
          KEY_SET, KEY_ID, { ...expected(), ...substitution }, KEY_POLICY,
        ),
      );
    }
  });

  it("rejects a token after its 30-second lifetime and five-second clock-skew tolerance", async () => {
    const issuedAt = Date.now();
    const input = expected(issuedAt);
    const token = await createTenantDirectorySignerAssertion(
      KEY_SET, KEY_ID, input, KEY_POLICY,
    );

    await assert.rejects(
      verifyTenantDirectorySignerAssertion(
        KEY_SET, token, expected(issuedAt + 36_000), KEY_POLICY,
      ),
    );
  });
});
