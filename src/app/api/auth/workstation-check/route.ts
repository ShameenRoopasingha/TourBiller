import { NextResponse } from 'next/server';
import bcrypt from 'bcrypt';
import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { checkDistributedRateLimit } from '@/lib/rate-limit';
import { getClientIp, hashIpAddress } from '@/lib/crypto-utils';
import { registerOrSwitchWorkstation } from '@/lib/workstations';
import { recordAuditLog, recordSecurityEvent } from '@/lib/audit';

const DUMMY_BCRYPT_HASH = '$2b$10$CwTycUXWue0Thq9StjUM0uJ8u3i4bM2nK1h3v2r1W8kO5Q7X1qQ2u';
import {
    TRUSTED_DEVICE_COOKIE_NAME,
    TRUSTED_DEVICE_MAX_AGE_SECONDS,
    createTrustedDeviceToken,
    parseCookieValue,
    verifyMfaChallengeAgainstUser,
    verifyTrustedDeviceToken,
} from '@/lib/mfa';

const checkSchema = z.object({
    email: z.string().trim().email().max(254),
    password: z.string().min(1).max(200),
    totpCode: z.string().trim().max(32).optional(),
    trustDevice: z.boolean().optional().default(false),
    deviceId: z.string().trim().min(8).max(120),
    deviceLabel: z.string().trim().max(120).optional().default('Workstation Browser'),
    platform: z.string().trim().max(80).optional(),
    deactivateWorkstationId: z.string().trim().max(120).optional(),
});

export async function POST(request: Request) {
    try {
        const clientIp = getClientIp(request);
        const ipRl = await checkDistributedRateLimit(`ws-check-ip:${clientIp}`, 60, 15 * 60 * 1000);
        if (ipRl.limited) {
            return NextResponse.json(
                { allowed: false, error: 'Too many login attempts. Please try again later.' },
                { status: 429 }
            );
        }

        const rawJson = await request.json().catch(() => null);
        const parsed = checkSchema.safeParse(rawJson);
        if (!parsed.success) {
            return NextResponse.json(
                { allowed: false, error: parsed.error.issues[0]?.message || 'Invalid login request.' },
                { status: 400 }
            );
        }

        const email = parsed.data.email.toLowerCase();
        const emailRl = await checkDistributedRateLimit(`ws-check:${email}`, 30, 15 * 60 * 1000);
        if (emailRl.limited) {
            return NextResponse.json(
                { allowed: false, error: 'Too many login attempts for this email. Please wait 15 minutes.' },
                { status: 429 }
            );
        }

        const user = await prisma.user.findUnique({ where: { email } });
        if (!user) {
            await bcrypt.compare(parsed.data.password, DUMMY_BCRYPT_HASH);
            await recordSecurityEvent({
                event: 'WORKSTATION_AUTH_FAILED',
                outcome: 'FAILURE',
                ipAddress: clientIp,
                reason: 'Invalid credentials',
            });
            return NextResponse.json(
                { allowed: false, error: 'Invalid email or password. Please verify your credentials.' },
                { status: 401 }
            );
        }

        const validPassword = await bcrypt.compare(parsed.data.password, user.password);
        if (!validPassword) {
            await recordSecurityEvent({
                event: 'WORKSTATION_AUTH_FAILED',
                outcome: 'FAILURE',
                companyId: user.companyId,
                actorId: user.id,
                actorRole: user.role,
                ipAddress: clientIp,
                reason: 'Invalid password',
            });
            return NextResponse.json(
                { allowed: false, error: 'Invalid email or password. Please verify your credentials.' },
                { status: 401 }
            );
        }

        let usedTrustedDeviceBypass = false;
        if (user.mfaEnabled) {
            const trustedCookie = parseCookieValue(
                request.headers.get('cookie'),
                TRUSTED_DEVICE_COOKIE_NAME
            );
            const isTrustedDevice = verifyTrustedDeviceToken({
                token: trustedCookie,
                userId: user.id,
                deviceId: parsed.data.deviceId,
                tokenVersion: user.tokenVersion,
                mfaSecret: user.mfaSecret,
            });

            if (!parsed.data.totpCode) {
                if (isTrustedDevice) {
                    usedTrustedDeviceBypass = true;
                } else {
                    return NextResponse.json({
                        allowed: false,
                        code: 'MFA_REQUIRED',
                        mfaRequired: true,
                    });
                }
            } else {
                const mfaRl = await checkDistributedRateLimit(
                    `ws-mfa:${user.id}:${clientIp}`,
                    8,
                    15 * 60 * 1000
                );
                if (mfaRl.limited) {
                    await recordSecurityEvent({
                        event: 'WORKSTATION_MFA_RATE_LIMITED',
                        outcome: 'BLOCKED',
                        companyId: user.companyId,
                        actorId: user.id,
                        actorRole: user.role,
                        ipAddress: clientIp,
                        reason: 'Workstation MFA attempts exceeded',
                    });
                    return NextResponse.json(
                        { allowed: false, error: 'Too many authenticator attempts. Please try again in 15 minutes.' },
                        { status: 429 }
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
                        event: 'WORKSTATION_MFA_FAILED',
                        outcome: 'FAILURE',
                        companyId: user.companyId,
                        actorId: user.id,
                        actorRole: user.role,
                        ipAddress: clientIp,
                        reason: 'Invalid or replayed TOTP/backup code',
                    });
                    return NextResponse.json(
                        {
                            allowed: false,
                            code: 'INVALID_MFA_CODE',
                            error: 'Invalid 6-digit authenticator or backup code.',
                        },
                        { status: 401 }
                    );
                }
            }
        }

        const userAgent = request.headers.get('user-agent');
        const result = await registerOrSwitchWorkstation({
            companyId: user.companyId,
            userId: user.id,
            role: user.role,
            deviceId: parsed.data.deviceId,
            deviceLabel: parsed.data.deviceLabel,
            platform: parsed.data.platform,
            userAgent,
            deactivateWorkstationId: parsed.data.deactivateWorkstationId,
        });

        if (!result.allowed) {
            return NextResponse.json(result, { status: 409 });
        }

        if (result.switchedFromId) {
            await recordAuditLog({
                companyId: user.companyId,
                actorId: user.id,
                actorRole: user.role,
                action: 'WORKSTATION_SWITCH_DEACTIVATE',
                resourceType: 'ActiveWorkstation',
                resourceId: result.workstationId,
                ipAddress: hashIpAddress(clientIp),
                metadata: {
                    deactivatedWorkstationId: result.switchedFromId,
                    newDeviceLabel: parsed.data.deviceLabel,
                },
            });
        }

        const response = NextResponse.json({
            allowed: true,
            workstationId: result.workstationId,
            maxWorkstations: result.maxWorkstations,
            planLabel: result.planLabel,
            trustedDeviceBypass: usedTrustedDeviceBypass,
        });

        if (user.mfaEnabled && parsed.data.totpCode && parsed.data.trustDevice) {
            const token = createTrustedDeviceToken({
                userId: user.id,
                deviceId: parsed.data.deviceId,
                tokenVersion: user.tokenVersion,
                mfaSecret: user.mfaSecret,
            });
            response.cookies.set(TRUSTED_DEVICE_COOKIE_NAME, token, {
                httpOnly: true,
                sameSite: 'lax',
                secure: process.env.NODE_ENV === 'production',
                path: '/',
                maxAge: TRUSTED_DEVICE_MAX_AGE_SECONDS,
            });
        }

        return response;
    } catch (error) {
        console.error('Workstation check error:', error);
        return NextResponse.json(
            { allowed: false, error: 'Unable to verify workstation seat limit.' },
            { status: 500 }
        );
    }
}
