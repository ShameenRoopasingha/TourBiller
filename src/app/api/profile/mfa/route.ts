import { NextResponse } from 'next/server';
import bcrypt from 'bcrypt';
import QRCode from 'qrcode';
import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { requireAuth } from '@/lib/auth-guard';
import { enforceApiRateLimit } from '@/lib/api-rate-limit';
import {
    TRUSTED_DEVICE_COOKIE_NAME,
    buildOtpAuthUri,
    decryptMfaSecret,
    encryptMfaSecret,
    generateBackupCodes,
    generateTotpSecret,
    parseCookieValue,
    verifyMfaChallengeAgainstUser,
    verifyTotpCodeWithStep,
} from '@/lib/mfa';
import { recordAuditLog, recordSecurityEvent } from '@/lib/audit';
import { revokeAllUserSessions } from '@/lib/sessions';
import { getClientIp, hashIpAddress } from '@/lib/security';

const beginOrEnableSchema = z.discriminatedUnion('action', [
    z.object({
        action: z.literal('begin'),
        currentPassword: z.string().min(1, 'Current password is required').max(200),
    }),
    z.object({
        action: z.literal('enable'),
        currentPassword: z.string().min(1, 'Current password is required').max(200),
        code: z.string().trim().min(6).max(16),
    }),
    z.object({
        action: z.literal('regenerate'),
        currentPassword: z.string().min(1).max(200),
        code: z.string().trim().min(6).max(32),
    }),
    z.object({
        action: z.literal('untrust_device'),
    }),
    z.object({
        action: z.literal('revoke_all_devices'),
        currentPassword: z.string().min(1).max(200),
    }),
]);

const disableSchema = z.object({
    currentPassword: z.string().min(1).max(200),
    code: z.string().trim().min(6).max(32),
});

export async function GET(req: Request) {
    const authCheck = await requireAuth();
    if (!authCheck.authorized) {
        return NextResponse.json({ success: false, error: authCheck.error }, { status: 401 });
    }

    const rl = await enforceApiRateLimit(req, {
        prefix: 'vigil-mfa-status',
        identifier: authCheck.userId,
        maxAttempts: 30,
        windowMs: 15 * 60 * 1000,
    });
    if (rl.limited) return rl.response;

    const user = await prisma.user.findUnique({
        where: { id: authCheck.userId },
        select: {
            mfaEnabled: true,
            mfaBackupCodes: true,
        },
    });

    if (!user) {
        return NextResponse.json({ success: false, error: 'User not found' }, { status: 404 });
    }

    const hasTrustedDeviceCookie = Boolean(
        parseCookieValue(req.headers.get('cookie'), TRUSTED_DEVICE_COOKIE_NAME)
    );

    return NextResponse.json(
        {
            success: true,
            mfaEnabled: user.mfaEnabled,
            backupCodesRemaining: user.mfaBackupCodes?.length ?? 0,
            currentBrowserTrusted: hasTrustedDeviceCookie,
        },
        { headers: { 'Cache-Control': 'no-store' } }
    );
}

export async function POST(req: Request) {
    const authCheck = await requireAuth();
    if (!authCheck.authorized) {
        return NextResponse.json({ success: false, error: authCheck.error }, { status: 401 });
    }

    const rl = await enforceApiRateLimit(req, {
        prefix: 'vigil-mfa-setup',
        identifier: authCheck.userId,
        maxAttempts: 15,
        windowMs: 15 * 60 * 1000,
    });
    if (rl.limited) return rl.response;

    const body = await req.json().catch(() => null);
    const parsed = beginOrEnableSchema.safeParse(body);
    if (!parsed.success) {
        return NextResponse.json(
            { success: false, error: parsed.error.issues[0]?.message || 'Invalid MFA request' },
            { status: 400 }
        );
    }

    const user = await prisma.user.findUnique({
        where: { id: authCheck.userId },
        select: {
            id: true,
            email: true,
            password: true,
            companyId: true,
            role: true,
            mfaEnabled: true,
            mfaSecret: true,
            mfaPendingSecret: true,
            mfaBackupCodes: true,
            lastTotpStep: true,
        },
    });

    if (!user) {
        return NextResponse.json({ success: false, error: 'User not found' }, { status: 404 });
    }

    if (parsed.data.action === 'begin') {
        const passwordOk = await bcrypt.compare(parsed.data.currentPassword, user.password);
        if (!passwordOk) {
            await recordSecurityEvent({
                event: 'MFA_SETUP_FAILED',
                outcome: 'FAILURE',
                severity: 'WARN',
                companyId: user.companyId,
                actorId: user.id,
                actorRole: user.role,
                resourceType: 'User',
                resourceId: user.id,
                ipAddress: getClientIp(req),
                reason: 'incorrect_current_password',
            });
            return NextResponse.json({ success: false, error: 'Incorrect current password.' }, { status: 401 });
        }

        const plainSecret = generateTotpSecret();
        const encryptedPending = encryptMfaSecret(plainSecret);
        const otpauthUri = buildOtpAuthUri({
            issuer: 'Vigil Tour Management',
            accountEmail: user.email,
            secret: plainSecret,
        });
        const qrDataUrl = await QRCode.toDataURL(otpauthUri, {
            width: 220,
            margin: 1,
            color: { dark: '#0f172a', light: '#ffffff' },
        });

        await prisma.user.update({
            where: { id: user.id },
            data: { mfaPendingSecret: encryptedPending },
        });

        return NextResponse.json(
            {
                success: true,
                manualSecret: plainSecret,
                otpauthUri,
                qrDataUrl,
            },
            { headers: { 'Cache-Control': 'no-store' } }
        );
    }

    if (parsed.data.action === 'enable') {
        const passwordOk = await bcrypt.compare(parsed.data.currentPassword, user.password);
        if (!passwordOk) {
            await recordSecurityEvent({
                event: 'MFA_ENABLE_FAILED',
                outcome: 'FAILURE',
                severity: 'WARN',
                companyId: user.companyId,
                actorId: user.id,
                actorRole: user.role,
                resourceType: 'User',
                resourceId: user.id,
                ipAddress: getClientIp(req),
                reason: 'incorrect_current_password',
            });
            return NextResponse.json({ success: false, error: 'Incorrect current password.' }, { status: 401 });
        }

        if (!user.mfaPendingSecret) {
            return NextResponse.json(
                { success: false, error: 'No pending authenticator setup found. Start setup first.' },
                { status: 400 }
            );
        }

        let plainSecret: string;
        try {
            plainSecret = decryptMfaSecret(user.mfaPendingSecret);
        } catch {
            return NextResponse.json(
                { success: false, error: 'Pending MFA secret expired or invalid. Please restart setup.' },
                { status: 400 }
            );
        }

        const totpResult = verifyTotpCodeWithStep(plainSecret, parsed.data.code);
        if (!totpResult.valid) {
            await recordSecurityEvent({
                event: 'MFA_ENABLE_FAILED',
                outcome: 'FAILURE',
                severity: 'WARN',
                companyId: user.companyId,
                actorId: user.id,
                actorRole: user.role,
                resourceType: 'User',
                resourceId: user.id,
                ipAddress: getClientIp(req),
                reason: 'invalid_totp_code',
            });
            return NextResponse.json(
                { success: false, error: 'Invalid 6-digit authenticator code. Please try again.' },
                { status: 400 }
            );
        }

        const { plainCodes, hashedCodes } = generateBackupCodes(8);

        await prisma.user.update({
            where: { id: user.id },
            data: {
                mfaEnabled: true,
                mfaSecret: user.mfaPendingSecret,
                mfaPendingSecret: null,
                mfaBackupCodes: hashedCodes,
                lastTotpStep: totpResult.matchedStep ?? null,
            },
        });

        await recordAuditLog({
            companyId: user.companyId,
            actorId: user.id,
            actorRole: user.role,
            action: 'MFA_ENABLED',
            resourceType: 'User',
            resourceId: user.id,
            ipAddress: hashIpAddress(getClientIp(req)),
        });

        return NextResponse.json(
            {
                success: true,
                mfaEnabled: true,
                backupCodes: plainCodes,
            },
            { headers: { 'Cache-Control': 'no-store' } }
        );
    }

    if (parsed.data.action === 'untrust_device') {
        await recordAuditLog({
            companyId: user.companyId,
            actorId: user.id,
            actorRole: user.role,
            action: 'MFA_DEVICE_UNTRUSTED',
            resourceType: 'User',
            resourceId: user.id,
            ipAddress: hashIpAddress(getClientIp(req)),
        });

        const res = NextResponse.json(
            { success: true, deviceUntrusted: true },
            { headers: { 'Cache-Control': 'no-store' } }
        );
        res.cookies.set(TRUSTED_DEVICE_COOKIE_NAME, '', {
            httpOnly: true,
            sameSite: 'lax',
            secure: process.env.NODE_ENV === 'production',
            path: '/',
            maxAge: 0,
        });
        return res;
    }

    if (parsed.data.action === 'revoke_all_devices') {
        const passwordOk = await bcrypt.compare(parsed.data.currentPassword, user.password);
        if (!passwordOk) {
            await recordSecurityEvent({
                event: 'MFA_REVOKE_DEVICES_FAILED',
                outcome: 'FAILURE',
                severity: 'WARN',
                companyId: user.companyId,
                actorId: user.id,
                actorRole: user.role,
                resourceType: 'User',
                resourceId: user.id,
                ipAddress: getClientIp(req),
                reason: 'incorrect_current_password',
            });
            return NextResponse.json({ success: false, error: 'Incorrect current password.' }, { status: 401 });
        }

        await prisma.user.update({
            where: { id: user.id },
            data: { tokenVersion: { increment: 1 } },
        });
        await revokeAllUserSessions(user.id);

        await recordAuditLog({
            companyId: user.companyId,
            actorId: user.id,
            actorRole: user.role,
            action: 'MFA_ALL_DEVICES_REVOKED',
            resourceType: 'User',
            resourceId: user.id,
            ipAddress: hashIpAddress(getClientIp(req)),
        });

        const res = NextResponse.json(
            { success: true, revokedAll: true },
            { headers: { 'Cache-Control': 'no-store' } }
        );
        res.cookies.set(TRUSTED_DEVICE_COOKIE_NAME, '', {
            httpOnly: true,
            sameSite: 'lax',
            secure: process.env.NODE_ENV === 'production',
            path: '/',
            maxAge: 0,
        });
        return res;
    }

    // action === 'regenerate'
    if (!user.mfaEnabled || !user.mfaSecret) {
        return NextResponse.json(
            { success: false, error: 'Two-factor authentication is not enabled.' },
            { status: 400 }
        );
    }

    const passwordOk = await bcrypt.compare(parsed.data.currentPassword, user.password);
    if (!passwordOk) {
        await recordSecurityEvent({
            event: 'MFA_REGENERATE_FAILED',
            outcome: 'FAILURE',
            severity: 'WARN',
            companyId: user.companyId,
            actorId: user.id,
            actorRole: user.role,
            resourceType: 'User',
            resourceId: user.id,
            ipAddress: getClientIp(req),
            reason: 'incorrect_current_password',
        });
        return NextResponse.json({ success: false, error: 'Incorrect current password.' }, { status: 401 });
    }

    const mfaRes = verifyMfaChallengeAgainstUser({
        encryptedSecret: user.mfaSecret,
        backupHashes: [],
        code: parsed.data.code,
        lastTotpStep: user.lastTotpStep,
    });
    if (!mfaRes.valid) {
        await recordSecurityEvent({
            event: 'MFA_REGENERATE_FAILED',
            outcome: 'FAILURE',
            severity: 'WARN',
            companyId: user.companyId,
            actorId: user.id,
            actorRole: user.role,
            resourceType: 'User',
            resourceId: user.id,
            ipAddress: getClientIp(req),
            reason: 'invalid_totp_code',
        });
        return NextResponse.json(
            { success: false, error: 'Invalid 6-digit authenticator code.' },
            { status: 401 }
        );
    }

    const { plainCodes, hashedCodes } = generateBackupCodes(8);
    await prisma.user.update({
        where: { id: user.id },
        data: {
            mfaBackupCodes: hashedCodes,
            ...(mfaRes.matchedTotpStep !== undefined ? { lastTotpStep: mfaRes.matchedTotpStep } : {}),
        },
    });

    await recordAuditLog({
        companyId: user.companyId,
        actorId: user.id,
        actorRole: user.role,
        action: 'MFA_BACKUP_CODES_REGENERATED',
        resourceType: 'User',
        resourceId: user.id,
        ipAddress: hashIpAddress(getClientIp(req)),
    });

    return NextResponse.json(
        {
            success: true,
            backupCodes: plainCodes,
        },
        { headers: { 'Cache-Control': 'no-store' } }
    );
}

export async function DELETE(req: Request) {
    const authCheck = await requireAuth();
    if (!authCheck.authorized) {
        return NextResponse.json({ success: false, error: authCheck.error }, { status: 401 });
    }

    const rl = await enforceApiRateLimit(req, {
        prefix: 'vigil-mfa-disable',
        identifier: authCheck.userId,
        maxAttempts: 10,
        windowMs: 15 * 60 * 1000,
    });
    if (rl.limited) return rl.response;

    const body = await req.json().catch(() => null);
    const parsed = disableSchema.safeParse(body);
    if (!parsed.success) {
        return NextResponse.json(
            { success: false, error: parsed.error.issues[0]?.message || 'Password and authenticator code are required.' },
            { status: 400 }
        );
    }

    const user = await prisma.user.findUnique({
        where: { id: authCheck.userId },
        select: {
            id: true,
            password: true,
            companyId: true,
            role: true,
            mfaEnabled: true,
            mfaSecret: true,
            mfaBackupCodes: true,
            lastTotpStep: true,
        },
    });

    if (!user) {
        return NextResponse.json({ success: false, error: 'User not found' }, { status: 404 });
    }

    const passwordOk = await bcrypt.compare(parsed.data.currentPassword, user.password);
    if (!passwordOk) {
        await recordSecurityEvent({
            event: 'MFA_DISABLE_FAILED',
            outcome: 'FAILURE',
            severity: 'WARN',
            companyId: user.companyId,
            actorId: user.id,
            actorRole: user.role,
            resourceType: 'User',
            resourceId: user.id,
            ipAddress: getClientIp(req),
            reason: 'incorrect_current_password',
        });
        return NextResponse.json({ success: false, error: 'Incorrect current password.' }, { status: 401 });
    }

    if (user.mfaEnabled) {
        const mfaRes = verifyMfaChallengeAgainstUser({
            encryptedSecret: user.mfaSecret,
            backupHashes: user.mfaBackupCodes || [],
            code: parsed.data.code,
            lastTotpStep: user.lastTotpStep,
        });
        if (!mfaRes.valid) {
            await recordSecurityEvent({
                event: 'MFA_DISABLE_FAILED',
                outcome: 'FAILURE',
                severity: 'WARN',
                companyId: user.companyId,
                actorId: user.id,
                actorRole: user.role,
                resourceType: 'User',
                resourceId: user.id,
                ipAddress: getClientIp(req),
                reason: 'invalid_mfa_code',
            });
            return NextResponse.json(
                { success: false, error: 'Invalid authenticator or backup code.' },
                { status: 401 }
            );
        }
    }

    await prisma.user.update({
        where: { id: user.id },
        data: {
            mfaEnabled: false,
            mfaSecret: null,
            mfaPendingSecret: null,
            mfaBackupCodes: [],
            lastTotpStep: null,
        },
    });

    await recordAuditLog({
        companyId: user.companyId,
        actorId: user.id,
        actorRole: user.role,
        action: 'MFA_DISABLED',
        resourceType: 'User',
        resourceId: user.id,
        ipAddress: hashIpAddress(getClientIp(req)),
    });

    const res = NextResponse.json({ success: true, mfaEnabled: false });
    res.cookies.set(TRUSTED_DEVICE_COOKIE_NAME, '', {
        httpOnly: true,
        sameSite: 'lax',
        secure: process.env.NODE_ENV === 'production',
        path: '/',
        maxAge: 0,
    });
    return res;
}
