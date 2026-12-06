import { NextRequest } from 'next/server';
import bcrypt from 'bcryptjs';
import { signDriverAccessToken } from '@/lib/jwt';
import {
  decodeBase32,
  encryptMfaSecret,
  generateTotpTokenForStep,
} from '@/lib/mfa';

jest.mock('@/lib/prisma', () => ({
  prisma: {
    user: {
      findUnique: jest.fn(),
      update: jest.fn(),
    },
    booking: {
      findFirst: jest.fn(),
    },
    tripActivity: {
      findMany: jest.fn(),
    },
    auditLog: {
      create: jest.fn().mockResolvedValue({ id: 'audit-1' }),
    },
  },
}));

jest.mock('@/lib/auth', () => ({
  auth: jest.fn(),
}));

jest.mock('@/lib/auth-guard', () => ({
  requireAuth: jest.fn(),
  requireAdmin: jest.fn(),
}));

jest.mock('@/lib/rate-limit', () => ({
  checkDistributedRateLimit: jest.fn().mockResolvedValue({ limited: false }),
}));

jest.mock('@/lib/subscription', () => ({
  checkTierFeature: jest.fn().mockResolvedValue({ allowed: true }),
}));

import { prisma } from '@/lib/prisma';
import * as authGuard from '@/lib/auth-guard';
import { authenticateBearerOrSession } from '@/lib/security';
import { getTripActivities } from '@/lib/trip-activity-actions';
import { POST as driverLoginPOST } from '@/app/api/driver/login/route';
import { GET as exchangeRateGET } from '@/app/api/exchange-rate/route';
import { POST as businessProfilePOST } from '@/app/api/business-profile/route';
import { buildCspHeader } from '@/lib/csp';

describe('Trust Boundary Hardening Regressions', () => {
  const secretBase32 = 'JBSWY3DPEHPK3PXP';
  const encryptedSecret = encryptMfaSecret(secretBase32);
  let passwordHash: string;

  beforeAll(async () => {
    passwordHash = await bcrypt.hash('DriverPass123!', 4);
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('TB-2/TB-4: POST /api/driver/login enforces TOTP MFA when user.mfaEnabled is true', async () => {
    (prisma.user.findUnique as jest.Mock).mockResolvedValue({
      id: 'drv_1',
      email: 'driver@vigil.lk',
      name: 'Kamal',
      role: 'DRIVER',
      companyId: 'comp_1',
      password: passwordHash,
      tokenVersion: 1,
      mfaEnabled: true,
      mfaSecret: encryptedSecret,
      mfaBackupCodes: [],
      company: { id: 'comp_1', companyName: 'Test Tours', logoUrl: null },
    });

    const resNoTotp = await driverLoginPOST(
      new Request('http://localhost/api/driver/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'driver@vigil.lk',
          password: 'DriverPass123!',
        }),
      })
    );
    const jsonNoTotp = await resNoTotp.json();
    expect(resNoTotp.status).toBe(401);
    expect(jsonNoTotp.code).toBe('MFA_REQUIRED');

    const step = Math.floor(Date.now() / 1000 / 30);
    const validTotp = generateTotpTokenForStep(decodeBase32(secretBase32), step);
    const resValid = await driverLoginPOST(
      new Request('http://localhost/api/driver/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'driver@vigil.lk',
          password: 'DriverPass123!',
          totpCode: validTotp,
        }),
      })
    );
    const jsonValid = await resValid.json();
    expect(resValid.status).toBe(200);
    expect(jsonValid.success).toBe(true);
    expect(jsonValid.data.token).toBeTruthy();
  });

  test('TB-4: authenticateBearerOrSession fails closed when tokenVersion mismatches DB', async () => {
    const staleVersionToken = signDriverAccessToken({
      id: 'drv_1',
      companyId: 'comp_1',
      role: 'DRIVER',
      tokenVersion: 1,
      sessionId: 'sess-stale-1',
    });

    (prisma.user.findUnique as jest.Mock).mockResolvedValueOnce({
      tokenVersion: 3, // User rotated password / reset tokenVersion
      companyId: 'comp_1',
      role: 'DRIVER',
    });

    const res = await authenticateBearerOrSession(
      new Request('http://localhost/api/driver/location', {
        headers: { authorization: `Bearer ${staleVersionToken}` },
      }),
      ['DRIVER']
    );
    expect(res).toMatchObject({ authenticated: false, status: 401 });
  });

  test('TB-5: getTripActivities blocks DRIVER from viewing another driver booking in same company', async () => {
    (authGuard.requireAuth as jest.Mock).mockResolvedValue({
      authorized: true,
      userId: 'drv_1',
      role: 'DRIVER',
      companyId: 'comp_1',
    });
    (prisma.booking.findFirst as jest.Mock).mockResolvedValueOnce(null);

    const res = await getTripActivities('booking_other_driver');
    expect(res.success).toBe(false);
    expect(res.error).toContain('Forbidden');
    expect(prisma.tripActivity.findMany).not.toHaveBeenCalled();
  });

  test('TB-6: /api/exchange-rate rejects invalid ISO codes and /api/business-profile rejects bad POST payload', async () => {
    const token = signDriverAccessToken({
      id: 'adm_1',
      companyId: 'comp_1',
      role: 'ADMIN',
      tokenVersion: 0,
      sessionId: 'sess-adm-1',
    });
    (prisma.user.findUnique as jest.Mock).mockResolvedValue({
      tokenVersion: 0,
      companyId: 'comp_1',
      role: 'ADMIN',
    });

    const badFx = await exchangeRateGET(
      new NextRequest('http://localhost/api/exchange-rate?from=../etc&to=LKR', {
        headers: { authorization: `Bearer ${token}` },
      })
    );
    expect(badFx.status).toBe(400);

    const badBp = await businessProfilePOST(
      new NextRequest('http://localhost/api/business-profile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ currency: 'INVALID_999' }),
      })
    );
    expect(badBp.status).toBe(400);
  });

  test('M-4: buildCspHeader uses strict script-src nonce in production while preserving style-src', () => {
    const prodCsp = buildCspHeader('test_nonce_123', true);
    expect(prodCsp).toContain("script-src 'self' 'nonce-test_nonce_123' 'strict-dynamic' https:");
    expect(prodCsp).not.toContain("'unsafe-eval'");
    expect(prodCsp).toContain("style-src 'self' 'unsafe-inline' https:");
    expect(prodCsp).toContain("object-src 'none'");
    expect(prodCsp).toContain('upgrade-insecure-requests');
  });
});
