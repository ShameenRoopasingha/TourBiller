# Vigil Cryptographic Inventory (OWASP ASVS v5.0.0 V11.1)

**System:** Vigil Tour Management Platform & Vigil Driver App  
**Last Updated:** 2026-12-06

| Usage Context | Algorithm / Primitive | Key Size / Work Factor | Key Origin / Derivation | Source Implementation |
| :--- | :--- | :--- | :--- | :--- |
| User & Driver Password Hashing | `bcrypt` / `bcryptjs` | Work factor 12 (12 rounds, 72-byte max) | Random per-password salt | `src/lib/user-actions.ts`, `src/lib/profile-actions.ts`, `src/lib/auth-actions.ts`, `src/app/api/driver/profile/route.ts` |
| MFA Backup Recovery Codes | `crypto.scryptSync` (`scrypt`) | 128-bit random salt, 64-byte derived key | Format `scrypt:<saltHex>:<hashHex>` (read fallback for legacy SHA-256) | `src/lib/mfa.ts` (`hashBackupCode`, `verifyAndConsumeBackupCode`) |
| MFA TOTP Secret At-Rest Encryption | AES-256-GCM (`aes-256-gcm`) | 256-bit key, 96-bit IV, 128-bit auth tag (`v2:` prefix) | HKDF-SHA256 from `MFA_ENCRYPTION_KEY` / `AUTH_SECRET` with info `vigil-mfa-secret-v2` | `src/lib/mfa.ts` (`getMfaEncryptionKey`, `encryptMfaSecret`, `decryptMfaSecret`) |
| MFA One-Time Passcodes | RFC 6238 TOTP (HMAC-SHA1) | 6 digits, 30s period, ±1 window | Encrypted per-user Base32 secret + `lastTotpStep` anti-replay | `src/lib/mfa.ts` (`verifyTotpCodeWithStep`, `verifyMfaChallengeAgainstUser`) |
| Trusted Browser Device Cookie | HMAC-SHA256 | 256-bit signing key (`__Host-vigil_trusted_device`, 7d TTL) | HKDF-SHA256 with info `vigil-trusted-device-v2` + user `tokenVersion` binding | `src/lib/mfa.ts` (`createTrustedDeviceToken`, `verifyTrustedDeviceToken`) |
| Driver Mobile Access Tokens (JWT) | JWS `HS256` (HMAC-SHA256) | >= 256-bit `AUTH_SECRET` / `NEXTAUTH_SECRET` / `DRIVER_JWT_SECRET` | Pinned `HS256`, `iss: 'vigil-platform'`, `aud: 'vigil-driver-app'`, `typ: 'access'`, `jti`, `tokenVersion` | `src/lib/jwt.ts` (`signDriverAccessToken`, `verifyDriverAccessToken`) |
| Web Session Cookie Encryption | NextAuth v5 JWE (`AUTH_SECRET`) | Minimum 32 chars enforced in production (`src/lib/env.ts`) | HKDF/A256CBC-HS512 via NextAuth + server `UserSession` (`user_sessions`) | `src/lib/auth.ts`, `src/lib/env.ts`, `src/lib/sessions.ts` |
| Opaque Reset, Verification & Guest Tracking Tokens | SHA-256 Digest (`createHash('sha256')`) | 256-bit digest over 256-bit CSPRNG hex token or 6-digit CSPRNG OTP | Unsalted fast cryptographic hash over high-entropy opaque secret | `src/lib/crypto-utils.ts` (`hashOpaqueToken`), `src/lib/auth-actions.ts`, `src/app/api/bookings/[id]/share-link/route.ts` |
| Bitgard Billing Webhook & Telemetry Signatures | HMAC-SHA256 (`v1,<base64>`) | Shared `BITGARD_SYNC_SECRET`, 5-min timestamp replay window + single-use nonce | `timestamp.deliveryId.rawBody` canonical string | `src/lib/security.ts` (`verifyBitgardSyncSignature`), `src/lib/subscription-actions.ts`, `src/lib/vehicle-usage.ts` |
| Log IP Privacy Pseudonymization | HMAC-SHA256 / SHA-256 | 16-char truncated hex digest | Keyed via `AUDIT_IP_SALT` / `AUTH_SECRET` | `src/lib/crypto-utils.ts` (`hashIpAddress`), `src/lib/audit.ts` |
| CSPRNG Operations (CSP Nonce, Tokens, Device IDs) | Web Crypto `getRandomValues` & Node `crypto.randomBytes`/`randomInt` | 128-bit to 256-bit | Hardware/OS CSPRNG | `src/proxy.ts`, `src/app/login/page.tsx`, `src/lib/sessions.ts`, `src/lib/auth-actions.ts` |
| Mobile Token Storage | Android Keystore / iOS Keychain | Hardware-backed via `expo-secure-store` | No unencrypted `AsyncStorage` fallback | `vigil-driver-app/src/utils/secureTokenStorage.ts` |
| Transport Security | HTTPS / TLS + HSTS | `max-age=31536000; includeSubDomains` | Platform TLS edge termination + strict security headers | `next.config.ts` |
