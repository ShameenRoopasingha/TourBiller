import bcrypt from 'bcrypt';
import {
  TRUSTED_DEVICE_COOKIE_NAME,
  TRUSTED_DEVICE_MAX_AGE_SECONDS,
  createTrustedDeviceToken,
  encryptMfaSecret,
  generateTotpTokenForStep,
  decodeBase32,
  parseCookieValue,
  verifyTrustedDeviceToken,
} from '@/lib/mfa';

jest.mock('@/lib/prisma', () => ({
  prisma: {
    user: {
      findUnique: jest.fn(),
      update: jest.fn(),
    },
  },
}));

jest.mock('@/lib/auth', () => ({
  auth: jest.fn(),
}));

jest.mock('@/lib/auth-guard', () => ({
  requireAuth: jest.fn(),
}));

jest.mock('@/lib/api-rate-limit', () => ({
  enforceApiRateLimit: jest.fn().mockResolvedValue({ limited: false }),
}));

jest.mock('@/lib/rate-limit', () => ({
  checkDistributedRateLimit: jest.fn().mockResolvedValue({ limited: false }),
}));

jest.mock('@/lib/workstations', () => ({
  registerOrSwitchWorkstation: jest.fn().mockResolvedValue({
    allowed: true,
    workstationId: 'ws_1',
    maxWorkstations: 3,
    planLabel: 'Professional',
  }),
}));

jest.mock('@/lib/audit', () => ({
  recordAuditLog: jest.fn(),
  recordSecurityEvent: jest.fn(),
}));

import { prisma } from '@/lib/prisma';
import { requireAuth } from '@/lib/auth-guard';
import { POST as workstationCheckPost } from '@/app/api/auth/workstation-check/route';
import { POST as profileMfaPOST } from '@/app/api/profile/mfa/route';

describe('trusted device token security', () => {
  const baseParams = {
    userId: 'user_abc',
    deviceId: 'dev_browser_123456',
    tokenVersion: 4,
    mfaSecret: 'v1:encrypted_secret_payload',
    nowSeconds: 1_700_000_000,
  };

  test('verifies a valid trusted-device token within 7 days', () => {
    const token = createTrustedDeviceToken(baseParams);
    expect(
      verifyTrustedDeviceToken({
        ...baseParams,
        token,
        nowSeconds: baseParams.nowSeconds + 60,
      })
    ).toBe(true);
  });

  test('rejects mismatched user, stolen cookie on another device, tokenVersion bump, mfa rotation, expiry, or tampering', () => {
    const token = createTrustedDeviceToken(baseParams);

    expect(
      verifyTrustedDeviceToken({ ...baseParams, userId: 'other_user', token })
    ).toBe(false);
    expect(
      verifyTrustedDeviceToken({ ...baseParams, deviceId: 'different_browser_id', token })
    ).toBe(false);
    expect(
      verifyTrustedDeviceToken({ ...baseParams, tokenVersion: 5, token })
    ).toBe(false);
    expect(
      verifyTrustedDeviceToken({
        ...baseParams,
        mfaSecret: 'v1:rotated_secret_payload',
        token,
      })
    ).toBe(false);
    expect(
      verifyTrustedDeviceToken({
        ...baseParams,
        token,
        nowSeconds: baseParams.nowSeconds + TRUSTED_DEVICE_MAX_AGE_SECONDS + 1,
      })
    ).toBe(false);
    expect(
      verifyTrustedDeviceToken({
        ...baseParams,
        token: `${token}tamper`,
      })
    ).toBe(false);
  });

  test('parses target cookie from multi-cookie header cleanly', () => {
    const token = createTrustedDeviceToken(baseParams);
    const header = `other=123; ${TRUSTED_DEVICE_COOKIE_NAME}=${encodeURIComponent(token)}; theme=dark`;
    expect(parseCookieValue(header, TRUSTED_DEVICE_COOKIE_NAME)).toBe(token);
    expect(parseCookieValue(header, 'missing')).toBeUndefined();
  });
});

describe('/api/auth/workstation-check trusted-device 2FA flow', () => {
  const secretBase32 = 'JBSWY3DPEHPK3PXP';
  const encryptedSecret = encryptMfaSecret(secretBase32);
  let passwordHash: string;

  beforeAll(async () => {
    passwordHash = await bcrypt.hash('CorrectHorseBattery1!', 4);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    (prisma.user.findUnique as jest.Mock).mockResolvedValue({
      id: 'user_1',
      companyId: 'comp_1',
      email: 'owner@vigil.lk',
      role: 'OWNER',
      password: passwordHash,
      tokenVersion: 2,
      mfaEnabled: true,
      mfaSecret: encryptedSecret,
      mfaBackupCodes: [],
    });
  });

  test('requires MFA initially, issues trusted-device cookie when checked, and bypasses MFA on subsequent login on same device', async () => {
    const deviceId = 'device_fp_chrome_01';

    // 1. First login without totpCode or trusted cookie -> asks MFA
    const req1 = new Request('http://localhost:3000/api/auth/workstation-check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'owner@vigil.lk',
        password: 'CorrectHorseBattery1!',
        deviceId,
      }),
    });
    const res1 = await workstationCheckPost(req1);
    const json1 = await res1.json();
    expect(json1.code).toBe('MFA_REQUIRED');
    expect(json1.mfaRequired).toBe(true);

    // 2. Submit valid TOTP with trustDevice: true -> sets HttpOnly cookie
    const currentStep = Math.floor(Date.now() / 1000 / 30);
    const validTotp = generateTotpTokenForStep(decodeBase32(secretBase32), currentStep);

    const req2 = new Request('http://localhost:3000/api/auth/workstation-check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'owner@vigil.lk',
        password: 'CorrectHorseBattery1!',
        totpCode: validTotp,
        trustDevice: true,
        deviceId,
      }),
    });
    const res2 = await workstationCheckPost(req2);
    const json2 = await res2.json();
    expect(res2.status).toBe(200);
    expect(json2.allowed).toBe(true);

    const setCookieHeader = res2.headers.get('set-cookie') || '';
    expect(setCookieHeader).toContain(`${TRUSTED_DEVICE_COOKIE_NAME}=`);
    const cookieVal = parseCookieValue(setCookieHeader.split(',')[0], TRUSTED_DEVICE_COOKIE_NAME);
    expect(cookieVal).toBeTruthy();

    // 3. Subsequent login on SAME device with cookie and NO totpCode -> bypasses 2FA
    const req3 = new Request('http://localhost:3000/api/auth/workstation-check', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        cookie: `${TRUSTED_DEVICE_COOKIE_NAME}=${encodeURIComponent(cookieVal!)}`,
      },
      body: JSON.stringify({
        email: 'owner@vigil.lk',
        password: 'CorrectHorseBattery1!',
        deviceId,
      }),
    });
    const res3 = await workstationCheckPost(req3);
    const json3 = await res3.json();
    expect(res3.status).toBe(200);
    expect(json3.allowed).toBe(true);
    expect(json3.trustedDeviceBypass).toBe(true);

    // 4. Using that same cookie on DIFFERENT deviceId -> STILL blocked by MFA_REQUIRED
    const req4 = new Request('http://localhost:3000/api/auth/workstation-check', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        cookie: `${TRUSTED_DEVICE_COOKIE_NAME}=${encodeURIComponent(cookieVal!)}`,
      },
      body: JSON.stringify({
        email: 'owner@vigil.lk',
        password: 'CorrectHorseBattery1!',
        deviceId: 'different_pc_firefox',
      }),
    });
    const res4 = await workstationCheckPost(req4);
    const json4 = await res4.json();
    expect(json4.code).toBe('MFA_REQUIRED');
  });

  test('M-5: POST /api/profile/mfa untrust_device clears cookie and revoke_all_devices increments tokenVersion', async () => {
    (requireAuth as jest.Mock).mockResolvedValue({
      authorized: true,
      userId: 'user_1',
      companyId: 'comp_1',
      role: 'OWNER',
    });
    (prisma.user.findUnique as jest.Mock).mockResolvedValue({
      id: 'user_1',
      email: 'owner@vigil.lk',
      role: 'OWNER',
      companyId: 'comp_1',
      password: passwordHash,
      mfaEnabled: true,
      mfaSecret: encryptedSecret,
      mfaPendingSecret: null,
      mfaBackupCodes: [],
    });

    const resUntrust = await profileMfaPOST(
      new Request('http://localhost/api/profile/mfa', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'untrust_device' }),
      })
    );
    expect(resUntrust.status).toBe(200);
    expect(resUntrust.headers.get('set-cookie')).toContain('Max-Age=0');

    const resRevokeAll = await profileMfaPOST(
      new Request('http://localhost/api/profile/mfa', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'revoke_all_devices',
          currentPassword: 'CorrectHorseBattery1!',
        }),
      })
    );
    expect(resRevokeAll.status).toBe(200);
    expect(prisma.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'user_1' },
        data: { tokenVersion: { increment: 1 } },
      })
    );
    expect(resRevokeAll.headers.get('set-cookie')).toContain('Max-Age=0');
  });
});
