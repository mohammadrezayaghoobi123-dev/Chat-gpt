const TARGETS = Object.freeze([
  Object.freeze({ name: "KNOWLEDGE_STORE", className: "KnowledgeStore" }),
  Object.freeze({ name: "ORCHESTRATOR_LEDGER", className: "OrchestratorLedger" }),
  Object.freeze({ name: "TENANT_DIRECTORY", className: "TenantDirectory" }),
]);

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

function namespacesForTarget(namespaceInventory, workerName) {
  return namespaceInventory.filter(namespace =>
    namespace &&
    namespace.script === workerName &&
    TARGETS.some(target => target.className === namespace.class),
  );
}

/**
 * Classify the live Staging Durable Object contract.
 *
 * The three application classes are expected to be either entirely absent
 * (a first-install release) or entirely present as SQLite-backed namespaces
 * owned by the Staging Worker. The already-existing WriteControl class is
 * validated separately and must remain bound to its existing namespace.
 *
 * The lifecycle is declarative Wrangler exports, not legacy migrations.
 */
export function inspectStagingDurableObjectBindings(
  bindingsInput,
  namespaceInventoryInput,
  workerName = "chat-gpt111-staging",
) {
  const bindings = requireArray(bindingsInput, "Worker bindings");
  const namespaceInventory = requireArray(namespaceInventoryInput, "Durable Object namespace inventory");

  if (typeof workerName !== "string" || workerName.length === 0) {
    throw invalidContract("Worker name is required.");
  }

  const targetBindings = bindings.filter(binding =>
    binding && typeof binding.name === "string" && TARGET_NAMES.has(binding.name),
  );
  const targetNamespaces = namespacesForTarget(namespaceInventory, workerName);

  if (targetBindings.length === 0 && targetNamespaces.length === 0) {
    return Object.freeze({
      state: "first-install",
      lifecycle: "declarative-exports",
      classes: Object.freeze([]),
    });
  }

  if (targetBindings.length !== TARGETS.length) {
    throw invalidContract("the complete target binding set must exist; partial provisioning is not safe.");
  }

  const resolved = [];
  const seenBindingNames = new Set();
  const seenNamespaceIds = new Set();

  for (const target of TARGETS) {
    const matches = bindingsForName(targetBindings, target.name);
    if (matches.length !== 1) {
      throw invalidContract("binding " + target.name + " must exist exactly once.");
    }

    const binding = matches[0];
    if (binding.type !== "durable_object_namespace" ||
        binding.class_name !== target.className ||
        typeof binding.namespace_id !== "string" ||
        !NAMESPACE_ID.test(binding.namespace_id)) {
      throw invalidContract("binding " + target.name + " has an invalid type, class, or namespace ID.");
    }

    if (seenBindingNames.has(binding.name)) {
      throw invalidContract("duplicate target binding name " + binding.name + ".");
    }
    seenBindingNames.add(binding.name);

    const normalizedId = binding.namespace_id.toLowerCase();
    if (seenNamespaceIds.has(normalizedId)) {
      throw invalidContract("multiple target classes alias the same Durable Object namespace.");
    }
    seenNamespaceIds.add(normalizedId);

    const namespaceMatches = namespaceInventory.filter(namespace =>
      namespace && typeof namespace.id === "string" &&
      namespace.id.toLowerCase() === normalizedId,
    );
    if (namespaceMatches.length !== 1) {
      throw invalidContract("namespace ID for " + target.name + " must resolve exactly once.");
    }

    const namespace = namespaceMatches[0];
    if (namespace.script !== workerName ||
        namespace.class !== target.className ||
        namespace.use_sqlite !== true) {
      throw invalidContract("namespace for " + target.name + " is not owned by the expected Worker/class or is not SQLite-backed.");
    }

    resolved.push(Object.freeze({
      name: target.name,
      className: target.className,
      storage: "sqlite",
      namespaceId: binding.namespace_id,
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

  return Object.freeze({
    state: "existing",
    lifecycle: "declarative-exports",
    classes: Object.freeze(resolved),
  });
}

/**
 * Require the existing Staging WriteControl binding and namespace to remain
 * identical across a release. This prevents accidental lifecycle deletion,
 * rename, namespace replacement, or detachment of the legacy SQLite data.
 */
export function assertStagingLegacyBindingPreserved(
  beforeBindingsInput,
  afterBindingsInput,
  namespaceInventoryInput,
  workerName = "chat-gpt111-staging",
) {
  const beforeBindings = requireArray(beforeBindingsInput, "Pre-release Worker bindings");
  const afterBindings = requireArray(afterBindingsInput, "Post-release Worker bindings");
  const before = bindingsForName(beforeBindings, "WRITE_CONTROL");
  if (before.length !== 1) {
    throw invalidContract("the existing Staging WRITE_CONTROL binding must exist exactly once before release.");
  }

  const prior = before[0];
  if (prior.type !== "durable_object_namespace" ||
      prior.class_name !== "WriteControl" ||
      typeof prior.namespace_id !== "string" ||
      !NAMESPACE_ID.test(prior.namespace_id)) {
    throw invalidContract("pre-release WRITE_CONTROL binding is malformed.");
  }

  const after = bindingsForName(afterBindings, "WRITE_CONTROL");
  if (after.length !== 1) {
    throw invalidContract("the existing WRITE_CONTROL binding must remain exactly once after release.");
  }

  const current = after[0];
  if (current.type !== prior.type ||
      current.class_name !== prior.class_name ||
      current.namespace_id !== prior.namespace_id) {
    throw invalidContract("existing WRITE_CONTROL binding changed during release.");
  }

  const namespaceInventory = requireArray(namespaceInventoryInput, "Durable Object namespace inventory");
  const namespaceMatches = namespaceInventory.filter(namespace =>
    namespace && namespace.id === prior.namespace_id,
  );
  if (namespaceMatches.length !== 1 ||
      namespaceMatches[0].script !== workerName ||
      namespaceMatches[0].class !== "WriteControl" ||
      namespaceMatches[0].use_sqlite !== true) {
    throw invalidContract("legacy WRITE_CONTROL namespace is missing or no longer owned by the expected Worker.");
  }

  return Object.freeze({
    preserved: true,
    bindingName: "WRITE_CONTROL",
    className: "WriteControl",
    namespaceId: prior.namespace_id,
    storage: "sqlite",
  });
}


/**
 * Detect only actual access to the legacy Worker binding. Merely exporting or
 * declaring the WriteControl class is allowed so the SQLite data lifecycle can
 * remain preserved without reopening the old public request path.
 */
export function usesLegacyWriteControlBindingReference(source) {
  if (typeof source !== "string") {
    throw invalidContract("Runtime source must be a string.");
  }

  const directAccess =
    /\b(?:env|ctx\s*\.\s*env|context\s*\.\s*env)\s*(?:(?:\?\s*)?\.\s*WRITE_CONTROL|\[\s*["']WRITE_CONTROL["']\s*\])/;
  const destructuredAccess =
    /\b(?:const|let|var)\s*\{[^}]*\bWRITE_CONTROL\b[^}]*\}\s*=\s*(?:env|ctx\s*\.\s*env|context\s*\.\s*env)\b/;
  return directAccess.test(source) || destructuredAccess.test(source);
}
