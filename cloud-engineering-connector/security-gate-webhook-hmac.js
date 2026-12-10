const SIGNATURE_PATTERN = /^sha256=([0-9a-f]{64})$/;

export async function verifyGitHubWebhookSignature(input) {
  try {
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
      return false;
    }

    const { rawBody, signatureHeader, secret } = input;
    if (
      !(rawBody instanceof Uint8Array)
      || typeof signatureHeader !== "string"
      || typeof secret !== "string"
      || secret.length === 0
    ) {
      return false;
    }

    const match = SIGNATURE_PATTERN.exec(signatureHeader);
    if (!match) return false;

    const suppliedDigest = new Uint8Array(32);
    const hexDigest = match[1];
    for (let index = 0; index < suppliedDigest.length; index += 1) {
      suppliedDigest[index] = Number.parseInt(hexDigest.slice(index * 2, index * 2 + 2), 16);
    }

    const bodySnapshot = new Uint8Array(rawBody.byteLength);
    bodySnapshot.set(rawBody);

    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );
    return await crypto.subtle.verify("HMAC", key, suppliedDigest, bodySnapshot);
  } catch {
    return false;
  }
}
