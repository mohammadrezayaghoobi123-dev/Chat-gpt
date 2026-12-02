const TARGETS = Object.freeze([
  Object.freeze({ name: "KNOWLEDGE_STORE", className: "KnowledgeStore" }),
  Object.freeze({ name: "ORCHESTRATOR_LEDGER", className: "OrchestratorLedger" }),
  Object.freeze({ name: "TENANT_DIRECTORY", className: "TenantDirectory" }),
]);

export const STAGING_WORKER_NAME = "chat-gpt111-staging";
export const STAGING_RATE_LIMIT_NAMESPACE = "78294164";
export const LEGACY_WRITE_CONTROL_NAMESPACE = "1d0f4257b609483eba4fc5fdb39ed781";

const TARGET_NAMES = new Set(TARGETS.map(target => target.name));
const NAMESPACE_ID = /^[a-f0-9]{32}$/i;

function invalidContract(reason) {
  return Object.assign(
    new Error("Staging Durable Object contract rejected: " + reason),
    { code: "STAGING_DURABLE_OBJECT_CONTRACT_INVALID" },
  );
}

function requireArray(value, label) {
  if (!Array.isArray(value)) throw invalidContract(label + " must be an array.");
  return value;
}

function bindingsForName(bindings, name) {
  return bindings.filter(binding => binding && binding.name === name);
}

function namespacesForTargets(namespaceInventory, workerName) {
  return namespaceInventory.filter(namespace =>
    namespace &&
    namespace.script === workerName &&
    TARGETS.some(target => target.className === namespace.class),
  );
}

/**
 * Read-only classification of application Durable Objects.
 * The deployment model is declarative Wrangler exports, not legacy migration tags.
 */
export function inspectStagingDurableObjectBindings(
  bindingsInput,
  namespaceInventoryInput,
  workerName = STAGING_WORKER_NAME,
) {
  const bindings = requireArray(bindingsInput, "Worker bindings");
  const namespaceInventory = requireArray(namespaceInventoryInput, "Durable Object namespace inventory");

  if (typeof workerName !== "string" || workerName.length === 0) {
    throw invalidContract("Worker name is required.");
  }

  const targetBindings = bindings.filter(binding =>
    binding && typeof binding.name === "string" && TARGET_NAMES.has(binding.name),
  );
  const targetNamespaces = namespacesForTargets(namespaceInventory, workerName);

  if (targetBindings.length === 0 && targetNamespaces.length === 0) {
    return Object.freeze({ state: "first-install", classes: Object.freeze([]) });
  }
  if (targetBindings.length !== TARGETS.length) {
    throw invalidContract("the complete target binding set must exist; partial provisioning is not safe.");
  }

  const resolved = [];
  const seenNamespaceIds = new Set();

  for (const target of TARGETS) {
    const matches = bindingsForName(targetBindings, target.name);
    if (matches.length !== 1) {
      throw invalidContract("binding " + target.name + " must exist exactly once.");
    }
    const binding = matches[0];
    if (
      binding.type !== "durable_object_namespace" ||
      binding.class_name !== target.className ||
      typeof binding.namespace_id !== "string" ||
      !NAMESPACE_ID.test(binding.namespace_id)
    ) {
      throw invalidContract("binding " + target.name + " has an invalid type, class, or namespace ID.");
    }

    const normalizedId = binding.namespace_id.toLowerCase();
    if (seenNamespaceIds.has(normalizedId)) {
      throw invalidContract("multiple target classes alias the same Durable Object namespace.");
    }
    seenNamespaceIds.add(normalizedId);

    const namespaceMatches = namespaceInventory.filter(namespace =>
      namespace && typeof namespace.id === "string" && namespace.id.toLowerCase() === normalizedId,
    );
    if (namespaceMatches.length !== 1) {
      throw invalidContract("namespace ID for " + target.name + " must resolve exactly once.");
    }

    const namespace = namespaceMatches[0];
    if (
      namespace.script !== workerName ||
      namespace.class !== target.className ||
      namespace.use_sqlite !== true
    ) {
      throw invalidContract("namespace for " + target.name + " is not owned by the expected Worker/class or is not SQLite-backed.");
    }

    resolved.push(Object.freeze({
      name: target.name,
      className: target.className,
      namespaceId: binding.namespace_id,
      storage: "sqlite",
    }));
  }

  if (targetNamespaces.length !== TARGETS.length) {
    throw invalidContract("namespace inventory contains an incomplete or orphaned target class set.");
  }
  for (const namespace of targetNamespaces) {
    if (!seenNamespaceIds.has(String(namespace.id).toLowerCase())) {
      throw invalidContract("namespace inventory contains an orphaned target class.");
    }
  }

  return Object.freeze({ state: "existing", classes: Object.freeze(resolved) });
}

/**
 * WriteControl is a live Staging SQLite class. Its binding and namespace must
 * remain unchanged across a release; this function never authorizes deletion.
 */
export function assertStagingWriteControlPreserved(
  beforeBindingsInput,
  afterBindingsInput,
  namespaceInventoryInput,
  workerName = STAGING_WORKER_NAME,
  expectedNamespaceId = LEGACY_WRITE_CONTROL_NAMESPACE,
) {
  const beforeBindings = requireArray(beforeBindingsInput, "Pre-release Worker bindings");
  const afterBindings = requireArray(afterBindingsInput, "Post-release Worker bindings");
  const namespaceInventory = requireArray(namespaceInventoryInput, "Durable Object namespace inventory");

  if (typeof expectedNamespaceId !== "string" || !NAMESPACE_ID.test(expectedNamespaceId)) {
    throw invalidContract("expected WriteControl namespace ID is malformed.");
  }

  const before = bindingsForName(beforeBindings, "WRITE_CONTROL");
  if (before.length !== 1) {
    throw invalidContract("the existing Staging WRITE_CONTROL binding must exist exactly once before release.");
  }
  const prior = before[0];
  if (
    prior.type !== "durable_object_namespace" ||
    prior.class_name !== "WriteControl" ||
    prior.namespace_id !== expectedNamespaceId
  ) {
    throw invalidContract("pre-release WRITE_CONTROL binding does not match the pinned legacy namespace.");
  }

  const after = bindingsForName(afterBindings, "WRITE_CONTROL");
  if (after.length !== 1) {
    throw invalidContract("the Staging WRITE_CONTROL binding must remain attached exactly once after release.");
  }
  if (
    after[0].type !== prior.type ||
    after[0].class_name !== prior.class_name ||
    after[0].namespace_id !== prior.namespace_id
  ) {
    throw invalidContract("the existing WRITE_CONTROL binding changed during release.");
  }

  const matches = namespaceInventory.filter(namespace =>
    namespace && namespace.id === expectedNamespaceId,
  );
  if (
    matches.length !== 1 ||
    matches[0].script !== workerName ||
    matches[0].class !== "WriteControl" ||
    matches[0].use_sqlite !== true
  ) {
    throw invalidContract("legacy WRITE_CONTROL namespace is missing, foreign, or no longer SQLite-backed.");
  }

  return Object.freeze({
    preserved: true,
    bindingName: "WRITE_CONTROL",
    className: "WriteControl",
    namespaceId: expectedNamespaceId,
    storage: "sqlite",
  });
}


export const STAGING_OAUTH_KV_NAMESPACE_ID = "4a2b689d12f34f3e8348720c0637589d";
export const STAGING_OAUTH_KV_NAMESPACE_TITLE = "chat-gpt111-oauth-staging";

/**
 * Verify that the exact Staging OAuth KV namespace is provisioned in this
 * account before deployment. This is read-only and does not create resources.
 */
export function assertOAuthKvNamespaceProvisioned(
  namespaceInventoryInput,
  expectedNamespaceId = STAGING_OAUTH_KV_NAMESPACE_ID,
  expectedTitle = STAGING_OAUTH_KV_NAMESPACE_TITLE,
) {
  const namespaceInventory = requireArray(namespaceInventoryInput, "Workers KV namespace inventory");
  if (typeof expectedNamespaceId !== "string" || !NAMESPACE_ID.test(expectedNamespaceId)) {
    throw invalidContract("expected OAuth KV namespace ID is malformed.");
  }
  if (typeof expectedTitle !== "string" || expectedTitle.length === 0) {
    throw invalidContract("expected OAuth KV namespace title is required.");
  }

  const idMatches = namespaceInventory.filter(namespace =>
    namespace && namespace.id === expectedNamespaceId,
  );
  if (idMatches.length !== 1 || idMatches[0].title !== expectedTitle) {
    throw invalidContract("the pinned OAuth KV namespace must exist exactly once with its expected title.");
  }

  const titleMatches = namespaceInventory.filter(namespace =>
    namespace && namespace.title === expectedTitle,
  );
  if (titleMatches.length !== 1) {
    throw invalidContract("the pinned OAuth KV namespace title must resolve exactly once.");
  }

  return Object.freeze({
    provisioned: true,
    namespaceId: expectedNamespaceId,
    title: expectedTitle,
  });
}

/**
 * Verify that the deployed Worker has exactly one OAUTH_KV binding attached
 * to the preflight-verified namespace. This never mutates Worker settings.
 */
export function assertOAuthKvBindingAttached(
  bindingsInput,
  expectedNamespaceId = STAGING_OAUTH_KV_NAMESPACE_ID,
) {
  const bindings = requireArray(bindingsInput, "Post-deploy Worker bindings");
  if (typeof expectedNamespaceId !== "string" || !NAMESPACE_ID.test(expectedNamespaceId)) {
    throw invalidContract("expected OAuth KV namespace ID is malformed.");
  }

  const matches = bindingsForName(bindings, "OAUTH_KV");
  if (
    matches.length !== 1 ||
    matches[0].type !== "kv_namespace" ||
    matches[0].namespace_id !== expectedNamespaceId
  ) {
    throw invalidContract("the deployed OAUTH_KV binding must resolve exactly once to the pinned Staging namespace.");
  }

  return Object.freeze({
    attached: true,
    bindingName: "OAUTH_KV",
    namespaceId: expectedNamespaceId,
  });
}
