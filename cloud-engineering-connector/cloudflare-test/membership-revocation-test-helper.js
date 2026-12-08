import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { canonicalJson } from "../orchestrator-protocol.js";

export async function configureMembershipRevocationTransitionSigner(
  tenantId,
  keyId = "test-transition-key",
  { configureLedger = true } = {},
) {
  if (typeof keyId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(keyId)) {
    throw new TypeError("Transition test key ID is invalid.");
  }
  const nowSeconds = Math.floor(Date.now() / 1000);
  const keyPair = await crypto.subtle.generateKey(
    { name: "Ed25519" },
    true,
    ["sign", "verify"],
  );
  const privateKeyBytes = new Uint8Array(
    await crypto.subtle.exportKey("pkcs8", keyPair.privateKey),
  );
  const encode = bytes => {
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary).replace(/=/g, "").replaceAll("+", "-").replaceAll("/", "_");
  };
  const publicKey = encode(new Uint8Array(await crypto.subtle.exportKey("raw", keyPair.publicKey)));
  const privateKey = encode(privateKeyBytes);
  const registry = canonicalJson({
    [keyId]: {
      notAfter: nowSeconds + 3600,
      notBefore: nowSeconds - 60,
      publicKey,
      purpose: "tenant-authorization-transition",
      status: "ACTIVE",
    },
  });
  const directory = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(tenantId));
  await runInDurableObject(directory, instance => {
    instance.env.TENANT_AUTHORIZATION_TRANSITION_SIGNING_KEY_ID = keyId;
    instance.env.TENANT_AUTHORIZATION_TRANSITION_SIGNING_PRIVATE_KEY_PKCS8_B64URL = privateKey;
  });
  if (configureLedger) {
    const ledger = env.ORCHESTRATOR_LEDGER.get(env.ORCHESTRATOR_LEDGER.idFromName("platform-task-admission-global-v1"));
    await runInDurableObject(ledger, instance => {
      instance.env.TENANT_AUTHORIZATION_TRANSITION_PUBLIC_KEYS = registry;
    });
  }
  privateKeyBytes.fill(0);
  return { registry, keyPair, keyId };
}
