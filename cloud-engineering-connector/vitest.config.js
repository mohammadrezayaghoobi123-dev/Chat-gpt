import { generateKeyPairSync, randomBytes } from "node:crypto";
import admissionSigner from "./admission-signer/worker.js";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const signerAuthKey = randomBytes(32).toString("hex");
const signerMasterKey = randomBytes(32).toString("base64");
const signerEnvironment = {
  ADMISSION_SIGNER_MASTER_KEYS: JSON.stringify({
    activeKeyId: "vitest-kek-v1",
    keys: { "vitest-kek-v1": signerMasterKey },
  }),
  TENANT_DIRECTORY_SIGNER_AUTH_KEYS: JSON.stringify({ test: signerAuthKey }),
  TENANT_DIRECTORY_SIGNER_AUTH_KEY_POLICY: JSON.stringify({ activeKeyId: "test", verifyOnlyUntil: {} }),
};
const directoryPermitPair = generateKeyPairSync("ed25519");
const directoryPermitPublicJwk = {
  ...directoryPermitPair.publicKey.export({ format: "jwk" }),
  ext: true,
  key_ops: ["verify"],
};
const directoryPermitPrivateJwk = {
  ...directoryPermitPair.privateKey.export({ format: "jwk" }),
  ext: true,
  key_ops: ["sign"],
};
const directoryPermitTestBindings = {
  TENANT_DIRECTORY_ENVIRONMENT: "staging",
  LEDGER_WORKER_ASSERTION_KEYS: JSON.stringify({ workerA: "a".repeat(64) }),
  TENANT_DIRECTORY_REGISTRY_PERMIT_PUBLIC_KEYS: JSON.stringify({
    registryA: directoryPermitPublicJwk.x,
  }),
  TENANT_DIRECTORY_REGISTRY_PERMIT_KEY_POLICY: JSON.stringify({
    revision: 7,
    activeKid: "registryA",
    verifyOnlyUntil: {},
  }),
  TENANT_DIRECTORY_TEST_PERMIT_PUBLIC_JWK: JSON.stringify(directoryPermitPublicJwk),
  TENANT_DIRECTORY_TEST_PERMIT_PRIVATE_JWK: JSON.stringify(directoryPermitPrivateJwk),
};

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.toml", environment: "staging" },
      miniflare: {
        bindings: {
          TENANT_DIRECTORY_SIGNER_AUTH_KEYS: signerEnvironment.TENANT_DIRECTORY_SIGNER_AUTH_KEYS,
          TENANT_DIRECTORY_SIGNER_AUTH_ACTIVE_KID: "test",
          TENANT_DIRECTORY_SIGNER_AUTH_KEY_POLICY: signerEnvironment.TENANT_DIRECTORY_SIGNER_AUTH_KEY_POLICY,
          ...directoryPermitTestBindings,
        },
        serviceBindings: {
          ADMISSION_SIGNER: request => admissionSigner.fetch(request, signerEnvironment),
        },
      },
    }),
  ],
  test: {
    include: ["cloudflare-test/**/*.test.js"],
    testTimeout: 15_000,
    hookTimeout: 15_000,
    fileParallelism: false,
  },
});
