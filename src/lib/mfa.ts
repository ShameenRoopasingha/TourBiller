import crypto from 'crypto';
import { hashOpaqueToken, timingSafeEqualStrings } from '@/lib/crypto-utils';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const BACKUP_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const TOTP_STEP_SECONDS = 30;
const TOTP_DIGITS = 6;

function getMasterSecretMaterial(): string {
    const raw =
        process.env.MFA_ENCRYPTION_KEY?.trim() ||
        process.env.AUTH_SECRET?.trim() ||
        process.env.NEXTAUTH_SECRET?.trim();

    if (!raw || raw.includes('replace-with') || raw === 'generate-a-secure-secret-here') {
        if (process.env.NODE_ENV === 'production') {
            throw new Error(
                'CRITICAL SECURITY ERROR: MFA_ENCRYPTION_KEY or AUTH_SECRET must be set in production.'
            );
        }
        return 'dev-only-vigil-mfa-encryption-key-change-me';
    }

    return raw;
}

function getMfaEncryptionKey(): Buffer {
    // Domain-separated HKDF-SHA256 derivation for MFA secret AES-256-GCM encryption (ASVS 11.1/11.2)
    return Buffer.from(
        crypto.hkdfSync(
            'sha256',
            Buffer.from(getMasterSecretMaterial(), 'utf8'),
            Buffer.from('vigil-mfa-salt-v1', 'utf8'),
            Buffer.from('vigil-mfa-aes-256-gcm', 'utf8'),
            32
        )
    );
}

function getLegacyMfaEncryptionKey(): Buffer {
    return crypto.createHash('sha256').update(getMasterSecretMaterial(), 'utf8').digest();
}

export function encodeBase32(buffer: Buffer): string {
    let bits = 0;
    let value = 0;
    let output = '';

    for (const byte of buffer) {
        value = (value << 8) | byte;
        bits += 8;
        while (bits >= 5) {
            output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
            bits -= 5;
        }
    }

    if (bits > 0) {
        output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
    }

    return output;
}

export function decodeBase32(input: string): Buffer {
    const clean = input.toUpperCase().replace(/[\s=-]+/g, '');
    let bits = 0;
    let value = 0;
    const out: number[] = [];

    for (const char of clean) {
        const idx = BASE32_ALPHABET.indexOf(char);
        if (idx === -1) {
            throw new Error('Invalid Base32 MFA secret');
        }
        value = (value << 5) | idx;
        bits += 5;
        if (bits >= 8) {
            out.push((value >>> (bits - 8)) & 0xff);
            bits -= 8;
        }
    }

    return Buffer.from(out);
}

export function generateTotpSecret(byteLength = 20): string {
    return encodeBase32(crypto.randomBytes(byteLength));
}

export function generateTotpTokenForStep(secretBytes: Buffer, counter: number): string {
    const counterBuf = Buffer.alloc(8);
    counterBuf.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
    counterBuf.writeUInt32BE(counter >>> 0, 4);

    const hmac = crypto.createHmac('sha1', secretBytes).update(counterBuf).digest();
    const offset = hmac[hmac.length - 1] & 0x0f;
    const binary =
        ((hmac[offset] & 0x7f) << 24) |
        ((hmac[offset + 1] & 0xff) << 16) |
        ((hmac[offset + 2] & 0xff) << 8) |
        (hmac[offset + 3] & 0xff);

    const mod = 10 ** TOTP_DIGITS;
    return String(binary % mod).padStart(TOTP_DIGITS, '0');
}

export function verifyTotpCodeWithStep(
    base32Secret: string,
    rawCode: string,
    nowMs: number = Date.now(),
    windowSteps = 1
): { valid: boolean; matchedStep?: number } {
    const cleanCode = rawCode.replace(/\s+/g, '');
    if (!/^\d{6}$/.test(cleanCode)) {
        return { valid: false };
    }

    let secretBytes: Buffer;
    try {
        secretBytes = decodeBase32(base32Secret);
    } catch {
        return { valid: false };
    }

    const currentCounter = Math.floor(nowMs / 1000 / TOTP_STEP_SECONDS);
    let matched = false;
    let matchedStep: number | undefined;

    for (let offset = -windowSteps; offset <= windowSteps; offset += 1) {
        const candidateStep = currentCounter + offset;
        const expected = generateTotpTokenForStep(secretBytes, candidateStep);
        if (timingSafeEqualStrings(cleanCode, expected)) {
            matched = true;
            matchedStep = candidateStep;
        }
    }

    return matched ? { valid: true, matchedStep } : { valid: false };
}

export function verifyTotpCode(
    base32Secret: string,
    rawCode: string,
    nowMs: number = Date.now(),
    windowSteps = 1
): boolean {
    return verifyTotpCodeWithStep(base32Secret, rawCode, nowMs, windowSteps).valid;
}

export function buildOtpAuthUri(params: {
    issuer: string;
    accountEmail: string;
    secret: string;
}): string {
    const label = `${encodeURIComponent(params.issuer)}:${encodeURIComponent(params.accountEmail)}`;
    const qs = new URLSearchParams({
        secret: params.secret,
        issuer: params.issuer,
        algorithm: 'SHA1',
        digits: String(TOTP_DIGITS),
        period: String(TOTP_STEP_SECONDS),
    });
    return `otpauth://totp/${label}?${qs.toString()}`;
}

export function encryptMfaSecret(plainSecret: string): string {
    const key = getMfaEncryptionKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(plainSecret, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `v2:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptMfaSecret(storedValue: string): string {
    if (!storedValue.startsWith('v1:') && !storedValue.startsWith('v2:')) {
        throw new Error('Unsupported encrypted MFA secret format');
    }
    const parts = storedValue.split(':');
    if (parts.length !== 4) {
        throw new Error('Malformed encrypted MFA secret');
    }
    const [version, ivHex, tagHex, cipherHex] = parts;
    const key = version === 'v2' ? getMfaEncryptionKey() : getLegacyMfaEncryptionKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    const decrypted = Buffer.concat([
        decipher.update(Buffer.from(cipherHex, 'hex')),
        decipher.final(),
    ]);
    return decrypted.toString('utf8');
}

export function hashBackupCode(rawNormalizedCode: string): string {
    // ASVS 6.5.2: Lookup secrets < 112 bits entropy use approved KDF (scrypt) with >= 32-bit random salt
    const salt = crypto.randomBytes(16).toString('hex');
    const derived = crypto.scryptSync(rawNormalizedCode, salt, 32, { N: 16384, r: 8, p: 1 }).toString('hex');
    return `scrypt:${salt}:${derived}`;
}

function matchesBackupCodeHash(normalizedCode: string, storedHash: string): boolean {
    if (storedHash.startsWith('scrypt:')) {
        const parts = storedHash.split(':');
        if (parts.length !== 3) return false;
        const [, salt, expectedHex] = parts;
        const derived = crypto.scryptSync(normalizedCode, salt, 32, { N: 16384, r: 8, p: 1 }).toString('hex');
        return timingSafeEqualStrings(derived, expectedHex);
    }
    // Legacy SHA-256 hash fallback for pre-migration backup codes
    const candidateHash = hashOpaqueToken(normalizedCode);
    return timingSafeEqualStrings(storedHash, candidateHash);
}

export function normalizeBackupCode(rawCode: string): string {
    return rawCode.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function generateBackupCodes(count = 8): {
    plainCodes: string[];
    hashedCodes: string[];
} {
    const plainCodes: string[] = [];
    const hashedCodes: string[] = [];

    for (let i = 0; i < count; i += 1) {
        let raw = '';
        for (let j = 0; j < 8; j += 1) {
            raw += BACKUP_ALPHABET[crypto.randomInt(0, BACKUP_ALPHABET.length)];
        }
        const formatted = `${raw.slice(0, 4)}-${raw.slice(4)}`;
        plainCodes.push(formatted);
        hashedCodes.push(hashBackupCode(raw));
    }

    return { plainCodes, hashedCodes };
}

export function verifyAndConsumeBackupCode(
    storedHashes: string[],
    rawCode: string
): { matched: boolean; remainingHashes: string[] } {
    const normalized = normalizeBackupCode(rawCode);
    if (normalized.length < 6) {
        return { matched: false, remainingHashes: storedHashes };
    }
    const idx = storedHashes.findIndex((h) => matchesBackupCodeHash(normalized, h));
    if (idx === -1) {
        return { matched: false, remainingHashes: storedHashes };
    }
    const remainingHashes = storedHashes.filter((_, i) => i !== idx);
    return { matched: true, remainingHashes };
}

export const TRUSTED_DEVICE_COOKIE_NAME =
    process.env.NODE_ENV === 'production' ? '__Host-vigil_trusted_device' : 'vigil_trusted_device';
export const TRUSTED_DEVICE_MAX_AGE_SECONDS = 7 * 24 * 60 * 60; // 7 days (tightened from 30 for ASVS L2)

function getTrustedDeviceSigningKey(): Buffer {
    return Buffer.from(
        crypto.hkdfSync(
            'sha256',
            Buffer.from(getMasterSecretMaterial(), 'utf8'),
            Buffer.from('vigil-trusted-device-salt-v1', 'utf8'),
            Buffer.from('vigil-trusted-device-hmac-sha256', 'utf8'),
            32
        )
    );
}

export function parseCookieValue(
    cookieHeader: string | null | undefined,
    name: string
): string | undefined {
    if (!cookieHeader) return undefined;
    const prefix = `${name}=`;
    for (const part of cookieHeader.split(';')) {
        const trimmed = part.trim();
        if (trimmed.startsWith(prefix)) {
            return decodeURIComponent(trimmed.slice(prefix.length));
        }
    }
    return undefined;
}

export function createTrustedDeviceToken(params: {
    userId: string;
    deviceId: string;
    tokenVersion: number;
    mfaSecret: string | null;
    nowSeconds?: number;
}): string {
    const nowSec = params.nowSeconds ?? Math.floor(Date.now() / 1000);
    const payload = {
        u: params.userId,
        d: hashOpaqueToken(params.deviceId).slice(0, 16),
        tv: params.tokenVersion,
        ms: hashOpaqueToken(params.mfaSecret || 'none').slice(0, 12),
        exp: nowSec + TRUSTED_DEVICE_MAX_AGE_SECONDS,
    };
    const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sigB64 = crypto
        .createHmac('sha256', getTrustedDeviceSigningKey())
        .update(payloadB64, 'utf8')
        .digest('base64url');
    return `${payloadB64}.${sigB64}`;
}

export function verifyTrustedDeviceToken(params: {
    token: string | null | undefined;
    userId: string;
    deviceId: string;
    tokenVersion: number;
    mfaSecret: string | null;
    nowSeconds?: number;
}): boolean {
    if (!params.token || !params.deviceId || params.deviceId.trim().length < 8) {
        return false;
    }

    const parts = params.token.split('.');
    if (parts.length !== 2) return false;
    const [payloadB64, sigB64] = parts;
    if (!payloadB64 || !sigB64) return false;

    const expectedSig = crypto
        .createHmac('sha256', getTrustedDeviceSigningKey())
        .update(payloadB64, 'utf8')
        .digest('base64url');

    if (!timingSafeEqualStrings(sigB64, expectedSig)) {
        return false;
    }

    try {
        const parsed = JSON.parse(
            Buffer.from(payloadB64, 'base64url').toString('utf8')
        ) as {
            u?: unknown;
            d?: unknown;
            tv?: unknown;
            ms?: unknown;
            exp?: unknown;
        };

        const nowSec = params.nowSeconds ?? Math.floor(Date.now() / 1000);
        const expectedDeviceHash = hashOpaqueToken(params.deviceId).slice(0, 16);
        const expectedSecretHash = hashOpaqueToken(params.mfaSecret || 'none').slice(0, 12);

        return (
            parsed.u === params.userId &&
            parsed.d === expectedDeviceHash &&
            parsed.tv === params.tokenVersion &&
            parsed.ms === expectedSecretHash &&
            typeof parsed.exp === 'number' &&
            Number.isFinite(parsed.exp) &&
            parsed.exp > nowSec
        );
    } catch {
        return false;
    }
}

export function verifyMfaChallengeAgainstUser(params: {
    encryptedSecret: string | null;
    backupHashes: string[];
    code: string;
    lastTotpStep?: number | null;
}):
    | { valid: true; usedBackupCode: boolean; remainingHashes: string[]; matchedTotpStep?: number }
    | { valid: false; usedBackupCode: false; remainingHashes: string[] } {
    const clean = params.code.trim();
    if (!clean) {
        return { valid: false, usedBackupCode: false, remainingHashes: params.backupHashes };
    }

    if (params.encryptedSecret && /^\d{6}$/.test(clean.replace(/\s+/g, ''))) {
        try {
            const secret = decryptMfaSecret(params.encryptedSecret);
            const totpRes = verifyTotpCodeWithStep(secret, clean);
            if (totpRes.valid && totpRes.matchedStep !== undefined) {
                // ASVS 6.5.1: Reject replay of already-used TOTP time step
                if (typeof params.lastTotpStep === 'number' && totpRes.matchedStep <= params.lastTotpStep) {
                    return { valid: false, usedBackupCode: false, remainingHashes: params.backupHashes };
                }
                return {
                    valid: true,
                    usedBackupCode: false,
                    remainingHashes: params.backupHashes,
                    matchedTotpStep: totpRes.matchedStep,
                };
            }
        } catch {
            // Fall through to backup code check or failure
        }
    }

    const backupRes = verifyAndConsumeBackupCode(params.backupHashes, clean);
    if (backupRes.matched) {
        return {
            valid: true,
            usedBackupCode: true,
            remainingHashes: backupRes.remainingHashes,
        };
    }

    return { valid: false, usedBackupCode: false, remainingHashes: params.backupHashes };
}
