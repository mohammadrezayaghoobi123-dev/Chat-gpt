import { createHash, randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";

export function generateExecutorCredential(randomSource = randomBytes) {
  const raw = randomSource(32);
  if (!raw || raw.byteLength !== 32) {
    throw new TypeError("Executor credential generator must return exactly 32 random bytes.");
  }
  const token = Buffer.from(raw).toString("base64url");
  const tokenSha256 = createHash("sha256").update(token, "utf8").digest("hex");
  return Object.freeze({ token, tokenSha256 });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const credential = generateExecutorCredential();
  process.stdout.write(
    "Copy the bearer token only into the dedicated OpenClaw Gateway environment:\n" +
    "MASTER_BRAIN_EXECUTOR_TOKEN=" + credential.token + "\n\n" +
    "Store only this SHA-256 digest in the Cloudflare PLATFORM_EXECUTOR_CLIENTS secret:\n" +
    credential.tokenSha256 + "\n\n" +
    "Do not commit either value or paste the bearer token into chat, logs, or task evidence.\n",
  );
}
