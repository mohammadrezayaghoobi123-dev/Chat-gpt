const TARGETS = Object.freeze([
  Object.freeze({ name: "KNOWLEDGE_STORE", className: "KnowledgeStore", migrationTag: "v1" }),
  Object.freeze({ name: "ORCHESTRATOR_LEDGER", className: "OrchestratorLedger", migrationTag: "v2" }),
  Object.freeze({ name: "TENANT_DIRECTORY", className: "TenantDirectory", migrationTag: "v3" }),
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
 * Classify the live Staging Durable Object contract without mutating Cloudflare.
 *
 * A clean first install is accepted only when all three target bindings and all
 * three target namespaces are absent. An existing installation is accepted
 * only when all bindings map one-to-one to namespaces owned by this Worker,
 * with the expected class names and SQLite storage enabled.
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
    return Object.freeze({ state: "first-install", classes: Object.freeze([]) });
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
      migrationTag: target.migrationTag,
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
    classes: Object.freeze(resolved),
  });
}

/**
 * Preserve an existing legacy WRITE_CONTROL binding exactly. This helper never
 * creates or deletes a binding; it only verifies a pre/post release snapshot.
 */
/**
 * Preserve the legacy WRITE_CONTROL Durable Object namespace and its data.
 * The Worker binding may be detached when the release config no longer uses it,
 * but if it remains attached it must retain the exact original namespace ID.
 * No deletion/rename is performed by this validator.
 */
export function assertStagingLegacyNamespacePreserved(
  beforeBindingsInput,
  afterBindingsInput,
  namespaceInventoryInput,
  workerName = "chat-gpt111-staging",
) {
  const beforeBindings = requireArray(beforeBindingsInput, "Pre-release Worker bindings");
  const afterBindings = requireArray(afterBindingsInput, "Post-release Worker bindings");
  const before = bindingsForName(beforeBindings, "WRITE_CONTROL");

  if (before.length === 0) return false;
  if (before.length !== 1) {
    throw invalidContract("legacy WRITE_CONTROL must exist exactly once before release.");
  }

  const prior = before[0];
  if (prior.type !== "durable_object_namespace" ||
      prior.class_name !== "WriteControl" ||
      typeof prior.namespace_id !== "string" ||
      !NAMESPACE_ID.test(prior.namespace_id)) {
    throw invalidContract("pre-release WRITE_CONTROL binding is malformed.");
  }

  const after = bindingsForName(afterBindings, "WRITE_CONTROL");
  if (after.length > 1) {
    throw invalidContract("post-release WRITE_CONTROL binding must not be duplicated.");
  }
  if (after.length === 1 &&
      (after[0].type !== prior.type ||
       after[0].class_name !== prior.class_name ||
       after[0].namespace_id !== prior.namespace_id)) {
    throw invalidContract("existing WRITE_CONTROL binding changed during release.");
  }

  const namespaceInventory = requireArray(
    namespaceInventoryInput,
    "Durable Object namespace inventory",
  );
  const namespaceMatches = namespaceInventory.filter(namespace =>
    namespace && namespace.id === prior.namespace_id,
  );
  if (namespaceMatches.length !== 1 ||
      namespaceMatches[0].script !== workerName ||
      namespaceMatches[0].class !== "WriteControl" ||
      namespaceMatches[0].use_sqlite !== true) {
    throw invalidContract("legacy WRITE_CONTROL namespace data is missing or no longer owned by the expected Worker.");
  }

  return true;
}
