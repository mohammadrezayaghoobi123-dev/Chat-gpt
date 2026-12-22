export async function createCloudflareAccessJwtFixture({
  issuer,
  audience,
  clientId,
  kid,
}) {
  const signingKeys = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: Uint8Array.of(1, 0, 1), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  const publicJwk = {
    ...(await crypto.subtle.exportKey("jwk", signingKeys.publicKey)),
    kid,
    alg: "RS256",
    use: "sig",
  };

  function base64Url(value) {
    const bytes = typeof value === "string" ? new TextEncoder().encode(value) : new Uint8Array(value);
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  }

  async function createToken(overrides = {}) {
    const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT", kid: publicJwk.kid }));
    const now = Math.floor(Date.now() / 1000);
    const payload = base64Url(JSON.stringify({
      iss: issuer,
      aud: [audience],
      exp: now + 300,
      iat: now,
      nbf: now - 5,
      type: "app",
      common_name: clientId,
      sub: "",
      ...overrides,
    }));
    const signingInput = header + "." + payload;
    const signature = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      signingKeys.privateKey,
      new TextEncoder().encode(signingInput),
    );
    return signingInput + "." + base64Url(signature);
  }

  return {
    publicJwk,
    createToken,
    validToken: await createToken(),
  };
}
