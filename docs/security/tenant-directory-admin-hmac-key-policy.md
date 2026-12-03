# TenantDirectory Admin HMAC Key Policy

## Configuration

The verifier reads:
- `TENANT_DIRECTORY_ADMIN_ASSERTION_KEYS`: JSON object mapping key IDs to 32–64-byte hexadecimal HMAC keys;
- `TENANT_DIRECTORY_ADMIN_ASSERTION_KEY_POLICY`: JSON policy object.

Policy format:

```json
{
  "activeKid": "admin-current",
  "verifyOnlyUntil": {
    "admin-previous": 1799000000000
  }
}
```

The example is structural only; do not copy its key IDs or timestamp as deployment configuration. The deadline is Unix epoch milliseconds.

## Rules

- Exactly one key is active and may sign new assertions.
- A previous key is accepted for verification only while its explicit deadline is in the future.
- Maximum configured overlap is 30 days from the verifier's current time.
- A multi-key ring without a policy is rejected.
- Unknown keys, malformed policy, missing grace metadata, overlong overlap, and expired previous-key assertions are rejected.
- An expired previous key may remain in the ring temporarily; it cannot verify assertions, while the active key remains usable. Remove the expired key and its policy entry together during the approved cleanup.
- The legacy no-policy mode is accepted only for a one-key ring.

## Rotation procedure

1. Prepare the new secret out of band and retain the current key securely.
2. Update the key ring and policy together so the new key is the sole active signer and the old key has an explicit verify-only deadline.
3. Switch assertion producers to the new active key.
4. Confirm new assertions verify and old assertions verify only before the deadline.
5. After the deadline, remove the old key and its policy entry together.
6. Verify active-key assertions still work and old-key assertions fail.

## Operational constraints

- Do not place raw HMAC key values in source control, PR bodies, logs, or test output.
- Configure Staging and Production only through a separately approved deployment change. This PR changes no live Worker variables or secrets.
- The assertion lifetime remains 60 seconds; key overlap is not token lifetime extension.
- The admin HMAC trust domain is independent from TenantDirectory-to-Admission-Signer HMAC and must not reuse its key material or policy.
