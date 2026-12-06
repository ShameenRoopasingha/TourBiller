import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import bcrypt from 'bcryptjs';
import { DriverLoginSchema } from '@/lib/validations';
import { signDriverAccessToken } from '@/lib/jwt';
import { checkDistributedRateLimit } from '@/lib/rate-limit';
import { getClientIp } from '@/lib/security';
import { checkTierFeature } from '@/lib/subscription';
import { verifyMfaChallengeAgainstUser } from '@/lib/mfa';
import { createUserSession } from '@/lib/sessions';
import { recordSecurityEvent } from '@/lib/audit';

const DUMMY_BCRYPT_HASH = '$2b$10$CwTycUXWue0Thq9StjUM0uJ8u3i4bM2nK1h3v2r1W8kO5Q7X1qQ2u';

export async function POST(req: Request) {
    try {
        const body = await req.json().catch(() => null);
        const parsed = DriverLoginSchema.safeParse(body);
        if (!parsed.success) {
            return NextResponse.json(
                { success: false, error: parsed.error.issues[0]?.message || 'Email and password are required' },
                { status: 400 }
            );
        }
        const { email, password } = parsed.data;

        const ip = getClientIp(req);
        const [ipRl, pairRl] = await Promise.all([
            checkDistributedRateLimit(`driver-login-ip:${ip}`, 40, 15 * 60 * 1000),
            checkDistributedRateLimit(`driver-login:${email}:${ip}`, 10, 15 * 60 * 1000),
        ]);
        if (ipRl.limited || pairRl.limited) {
            const retryAfterMs = Math.max(ipRl.retryAfterMs || 0, pairRl.retryAfterMs || 0, 60000);
            const retryMinutes = Math.ceil(retryAfterMs / 60000);
            await recordSecurityEvent({
                event: 'DRIVER_LOGIN_RATE_LIMITED',
                outcome: 'BLOCKED',
                ipAddress: ip,
                reason: 'Driver login rate limit exceeded',
            });
            return NextResponse.json(
                { success: false, error: `Too many login attempts. Please try again in ${retryMinutes} minute(s).` },
                { status: 429 }
            );
        }

        const user = await prisma.user.findUnique({
            where: { email },
            include: { company: true },
        });

        if (!user || user.role !== 'DRIVER') {
            // Timing equalization & generic error to prevent user/role enumeration (ASVS 6.3.8)
            await bcrypt.compare(password, DUMMY_BCRYPT_HASH);
            await recordSecurityEvent({
                event: 'DRIVER_LOGIN_FAILED',
                outcome: 'FAILURE',
                companyId: user?.companyId ?? null,
                actorId: user?.id ?? null,
                actorRole: user?.role ?? null,
                ipAddress: ip,
                reason: 'Invalid credentials or non-driver account',
            });
            return NextResponse.json({ success: false, error: 'Invalid credentials' }, { status: 401 });
        }

        const isValid = await bcrypt.compare(password, user.password);
        if (!isValid) {
            await recordSecurityEvent({
                event: 'DRIVER_LOGIN_FAILED',
                outcome: 'FAILURE',
                companyId: user.companyId,
                actorId: user.id,
                actorRole: user.role,
                ipAddress: ip,
                reason: 'Invalid password',
            });
            return NextResponse.json({ success: false, error: 'Invalid credentials' }, { status: 401 });
        }

        if (user.mfaEnabled) {
            const mfaRl = await checkDistributedRateLimit(
                `driver-mfa:${user.id}:${ip}`,
                8,
                15 * 60 * 1000
            );
            if (mfaRl.limited) {
                await recordSecurityEvent({
                    event: 'DRIVER_MFA_RATE_LIMITED',
                    outcome: 'BLOCKED',
                    companyId: user.companyId,
                    actorId: user.id,
                    actorRole: user.role,
                    ipAddress: ip,
                    reason: 'Driver MFA attempts exceeded',
                });
                return NextResponse.json(
                    { success: false, error: 'Too many authenticator attempts. Please try again later.' },
                    { status: 429 }
                );
            }

            if (!parsed.data.totpCode) {
                return NextResponse.json(
                    {
                        success: false,
                        code: 'MFA_REQUIRED',
                        mfaRequired: true,
                        error: 'Two-factor authentication code is required.',
                    },
                    { status: 401 }
                );
            }

            const mfaCheck = verifyMfaChallengeAgainstUser({
                encryptedSecret: user.mfaSecret,
                backupHashes: user.mfaBackupCodes || [],
                code: parsed.data.totpCode,
                lastTotpStep: user.lastTotpStep,
            });
            if (!mfaCheck.valid) {
                await recordSecurityEvent({
                    event: 'DRIVER_MFA_FAILED',
                    outcome: 'FAILURE',
                    companyId: user.companyId,
                    actorId: user.id,
                    actorRole: user.role,
                    ipAddress: ip,
                    reason: 'Invalid or replayed MFA code',
                });
                return NextResponse.json(
                    {
                        success: false,
                        code: 'INVALID_MFA_CODE',
                        error: 'Invalid 6-digit authenticator or backup code.',
                    },
                    { status: 401 }
                );
            }

            if (mfaCheck.usedBackupCode || typeof mfaCheck.matchedTotpStep === 'number') {
                await prisma.user.update({
                    where: { id: user.id },
                    data: {
                        ...(mfaCheck.usedBackupCode ? { mfaBackupCodes: mfaCheck.remainingHashes } : {}),
                        ...(typeof mfaCheck.matchedTotpStep === 'number'
                            ? { lastTotpStep: mfaCheck.matchedTotpStep }
                            : {}),
                    },
                });
            }
        }

        const subCheck = await checkTierFeature(user.companyId, 'driverMobileSync');
        if (!subCheck.allowed) {
            return NextResponse.json(
                { success: false, code: subCheck.code, error: subCheck.error },
                { status: 403 }
            );
        }

        const createdSession = await createUserSession({
            userId: user.id,
            companyId: user.companyId,
            clientType: 'MOBILE',
            deviceLabel: req.headers.get('user-agent')?.slice(0, 80) || 'Vigil Driver Mobile App',
            ipAddress: ip,
        });

        const token = signDriverAccessToken({
            id: user.id,
            companyId: user.companyId,
            role: user.role,
            tokenVersion: user.tokenVersion ?? 0,
            sessionId: createdSession.tokenId,
        });

        await recordSecurityEvent({
            event: 'DRIVER_LOGIN_SUCCESS',
            outcome: 'SUCCESS',
            companyId: user.companyId,
            actorId: user.id,
            actorRole: user.role,
            ipAddress: ip,
            metadata: { mfaEnabled: user.mfaEnabled, clientType: 'MOBILE' },
        });

        return NextResponse.json({
            success: true,
            data: {
                token,
                driver: {
                    id: user.id,
                    name: user.name,
                    email: user.email,
                    companyId: user.company?.id,
                    companyName: user.company?.companyName || 'Transport Company',
                    companyLogoUrl: user.company?.logoUrl || null,
                    avatarUrl: user.avatarUrl || null,
                },
            },
        });
    } catch (error) {
        console.error('Driver login error:', error instanceof Error ? error.name : 'Unknown');
        return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 });
    }
}
