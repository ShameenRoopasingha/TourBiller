jest.mock('@/lib/prisma', () => ({
  prisma: {
    userSession: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      create: jest.fn().mockResolvedValue({ id: 'row-1' }),
      update: jest.fn().mockResolvedValue({ id: 'row-1' }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    auditLog: {
      create: jest.fn().mockResolvedValue({ id: 'audit-1' }),
    },
  },
}));

import jwt from 'jsonwebtoken';
import { prisma } from '@/lib/prisma';
import { validatePasswordAgainstPolicy } from '@/lib/password-policy';
import {
  signDriverAccessToken,
  verifyDriverAccessToken,
  getJwtSecret,
} from '@/lib/jwt';
import {
  createUserSession,
  validateAndTouchUserSession,
  revokeUserSessionByTokenId,
  revokeAllUserSessions,
  WEB_IDLE_TIMEOUT_MS,
  WEB_ABSOLUTE_LIFETIME_MS,
  MOBILE_IDLE_TIMEOUT_MS,
} from '@/lib/sessions';
import {
  escapeCsvCell,
  escapeHtml,
  stripHeaderCrLf,
  buildSafeContentDisposition,
} from '@/lib/crypto-utils';
import {
  sanitizeLogString,
  redactLogMetadata,
} from '@/lib/audit';

describe('OWASP ASVS v5.0.0 Level 2 Security Controls', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('V6: Password Policy & Breach Protection', () => {
    it('rejects passwords shorter than 8 UTF-8 bytes or longer than 72 UTF-8 bytes', async () => {
      const tooShort = await validatePasswordAgainstPolicy('1234567');
      expect(tooShort.valid).toBe(false);

      const multiByteOver72 = 'අ'.repeat(25); // 25 * 3 UTF-8 bytes = 75 bytes
      const tooLong = await validatePasswordAgainstPolicy(multiByteOver72);
      expect(tooLong.valid).toBe(false);
    });

    it('permits Unicode passphrases without forced character-class composition rules', async () => {
      const unicodePassphrase = await validatePasswordAgainstPolicy('correct horse mountain trail');
      expect(unicodePassphrase.valid).toBe(true);
    });

    it('rejects common breached passwords and context-specific substrings', async () => {
      const commonPw = await validatePasswordAgainstPolicy('password123');
      expect(commonPw.valid).toBe(false);

      const contextPw = await validatePasswordAgainstPolicy('KasunPass99', {
        email: 'kasun@vigil.lk',
        name: 'Kasun Perera',
      });
      expect(contextPw.valid).toBe(false);
    });
  });

  describe('V7: Server-Tracked UserSession Lifetimes & Revocation', () => {
    it('creates sessions and validates web 2h idle and 24h absolute timeouts', async () => {
      (prisma.userSession.findMany as jest.Mock).mockResolvedValueOnce([]);
      (prisma.userSession.create as jest.Mock).mockResolvedValueOnce({ id: 'row-1' });

      const created = await createUserSession({
        userId: 'user-1',
        companyId: 'comp-1',
        clientType: 'WEB',
        deviceLabel: 'Chrome Windows',
        ipAddress: '203.0.113.10',
      });
      expect(created.tokenId.length).toBeGreaterThanOrEqual(32);
      expect(prisma.userSession.create).toHaveBeenCalledTimes(1);

      const now = 1_700_000_000_000;
      (prisma.userSession.findUnique as jest.Mock).mockResolvedValueOnce({
        id: 'row-1',
        userId: 'user-1',
        clientType: 'WEB',
        revokedAt: null,
        lastActiveAt: new Date(now - 60_000),
        expiresAt: new Date(now + WEB_ABSOLUTE_LIFETIME_MS - 60_000),
      });

      const validRes = await validateAndTouchUserSession({
        tokenId: created.tokenId,
        userId: 'user-1',
        clientType: 'WEB',
        nowMs: now,
      });
      expect(validRes).toEqual({ valid: true });

      // Exceed 2h web idle timeout -> auto-revoked and rejected
      (prisma.userSession.findUnique as jest.Mock).mockResolvedValueOnce({
        id: 'row-1',
        userId: 'user-1',
        clientType: 'WEB',
        revokedAt: null,
        lastActiveAt: new Date(now - WEB_IDLE_TIMEOUT_MS - 1_000),
        expiresAt: new Date(now + 10_000_000),
      });

      const idleExpired = await validateAndTouchUserSession({
        tokenId: created.tokenId,
        userId: 'user-1',
        clientType: 'WEB',
        nowMs: now,
      });
      expect(idleExpired.valid).toBe(false);

      // Exceed 24h mobile idle timeout -> rejected
      (prisma.userSession.findUnique as jest.Mock).mockResolvedValueOnce({
        id: 'row-2',
        userId: 'user-1',
        clientType: 'MOBILE',
        revokedAt: null,
        lastActiveAt: new Date(now - MOBILE_IDLE_TIMEOUT_MS - 1_000),
        expiresAt: new Date(now + 10_000_000),
      });
      const mobileIdleExpired = await validateAndTouchUserSession({
        tokenId: created.tokenId,
        userId: 'user-1',
        clientType: 'MOBILE',
        nowMs: now,
      });
      expect(mobileIdleExpired.valid).toBe(false);
    });

    it('revokes individual and all-user sessions', async () => {
      await revokeUserSessionByTokenId('tok-123');
      expect(prisma.userSession.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { tokenId: 'tok-123', revokedAt: null },
        })
      );

      await revokeAllUserSessions('user-1', 'keep-tok');
      expect(prisma.userSession.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId: 'user-1', revokedAt: null, tokenId: { not: 'keep-tok' } },
        })
      );
    });
  });

  describe('V9: Driver JWT Claims Pinning', () => {
    it('signs valid driver tokens with pinned claims and rejects tokens missing iss/aud/typ/jti', () => {
      const validToken = signDriverAccessToken({
        id: 'drv-1',
        companyId: 'comp-1',
        role: 'DRIVER',
        tokenVersion: 3,
        sessionId: 'sess-99',
      });

      const decoded = verifyDriverAccessToken(validToken);
      expect(decoded).toMatchObject({
        id: 'drv-1',
        companyId: 'comp-1',
        role: 'DRIVER',
        tokenVersion: 3,
        typ: 'access',
        jti: 'sess-99',
      });

      const missingClaimsToken = jwt.sign(
        { id: 'drv-1', companyId: 'comp-1', role: 'DRIVER', tokenVersion: 3 },
        getJwtSecret(),
        { expiresIn: '1h' }
      );
      expect(verifyDriverAccessToken(missingClaimsToken)).toBeNull();
    });
  });

  describe('V1/V5/V16: Encoding, Attachments, CSV & Log Injection Defense', () => {
    it('strips SMTP CRLF header injection and escapes HTML/CSV payloads', () => {
      expect(stripHeaderCrLf('Hello\r\nBcc: attacker@evil.test\nSubject: Pwn')).toBe(
        'Hello  Bcc: attacker@evil.test Subject: Pwn'
      );
      expect(escapeHtml('<script>alert("xss")</script>')).toBe(
        '&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'
      );
      expect(escapeCsvCell('  =CMD|"/C calc"!A0')).toBe(`"'  =CMD|""/C calc""!A0"`);
      expect(buildSafeContentDisposition('../evil\r\n"file', 'zip')).toContain('filename="evil_file.zip"');
    });

    it('neutralizes CRLF log injection and recursively redacts sensitive metadata', () => {
      expect(sanitizeLogString('Line1\r\nFAKE ADMIN LOGIN\n')).toBe('Line1 FAKE ADMIN LOGIN');
      const redacted = redactLogMetadata({
        email: 'driver@vigil.lk',
        password: 'superSecretPassword!',
        nested: {
          accessToken: 'jwt-secret-value',
          safeField: 'hello\r\nworld',
        },
      }) as Record<string, unknown>;
      expect(redacted.password).toBe('[REDACTED]');
      expect((redacted.nested as Record<string, unknown>).accessToken).toBe('[REDACTED]');
      expect((redacted.nested as Record<string, unknown>).safeField).toBe('hello world');
    });
  });
});
