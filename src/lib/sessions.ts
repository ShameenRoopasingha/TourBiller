import crypto from 'crypto';
import { prisma } from '@/lib/prisma';
import { hashIpAddress } from '@/lib/crypto-utils';

export const WEB_IDLE_TIMEOUT_MS = 2 * 60 * 60 * 1000; // 2 hours inactivity timeout (ASVS 7.3.1)
export const WEB_ABSOLUTE_LIFETIME_MS = 24 * 60 * 60 * 1000; // 24 hours max session lifetime (ASVS 7.3.2)
export const MOBILE_IDLE_TIMEOUT_MS = 24 * 60 * 60 * 1000; // 24 hours mobile driver inactivity timeout
export const MOBILE_ABSOLUTE_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000; // 7 days mobile max lifetime
export const MAX_CONCURRENT_USER_SESSIONS = 5; // Concurrent session cap per account (ASVS 7.1.2)
const ACTIVITY_TOUCH_INTERVAL_MS = 60 * 1000;

export type SessionClientType = 'WEB' | 'MOBILE';

function hasUserSessionModel(): boolean {
    const p = prisma as unknown as { userSession?: { findUnique?: unknown; create?: unknown } };
    return Boolean(p?.userSession && typeof p.userSession.findUnique === 'function' && typeof p.userSession.create === 'function');
}

export function generateSessionTokenId(): string {
    // >= 128-bit CSPRNG opaque token identifier (ASVS 7.2.3, 11.5.1)
    return crypto.randomBytes(24).toString('base64url');
}

export function getSessionLimits(clientType: SessionClientType): {
    idleTimeoutMs: number;
    absoluteLifetimeMs: number;
} {
    if (clientType === 'MOBILE') {
        return {
            idleTimeoutMs: MOBILE_IDLE_TIMEOUT_MS,
            absoluteLifetimeMs: MOBILE_ABSOLUTE_LIFETIME_MS,
        };
    }
    return {
        idleTimeoutMs: WEB_IDLE_TIMEOUT_MS,
        absoluteLifetimeMs: WEB_ABSOLUTE_LIFETIME_MS,
    };
}

export async function createUserSession(params: {
    userId: string;
    companyId: string;
    clientType: SessionClientType;
    deviceLabel?: string | null;
    ipAddress?: string | null;
    tokenId?: string;
}): Promise<{ tokenId: string; expiresAt: Date }> {
    const tokenId = params.tokenId || generateSessionTokenId();
    const { absoluteLifetimeMs } = getSessionLimits(params.clientType);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + absoluteLifetimeMs);

    if (!hasUserSessionModel()) {
        return { tokenId, expiresAt };
    }

    // Enforce concurrent session limit by revoking oldest active sessions above threshold (ASVS 7.1.2)
    const activeSessions = await prisma.userSession.findMany({
        where: {
            userId: params.userId,
            revokedAt: null,
            expiresAt: { gt: now },
        },
        orderBy: { lastActiveAt: 'desc' },
        select: { id: true },
    });

    if (activeSessions.length >= MAX_CONCURRENT_USER_SESSIONS) {
        const toRevokeIds = activeSessions
            .slice(MAX_CONCURRENT_USER_SESSIONS - 1)
            .map((s) => s.id);
        if (toRevokeIds.length > 0) {
            await prisma.userSession.updateMany({
                where: { id: { in: toRevokeIds } },
                data: { revokedAt: now },
            });
        }
    }

    await prisma.userSession.create({
        data: {
            companyId: params.companyId,
            userId: params.userId,
            tokenId,
            clientType: params.clientType,
            deviceLabel: params.deviceLabel ? params.deviceLabel.slice(0, 100) : null,
            ipHash: params.ipAddress ? hashIpAddress(params.ipAddress) : null,
            lastActiveAt: now,
            expiresAt,
        },
    });

    return { tokenId, expiresAt };
}

export async function validateAndTouchUserSession(params: {
    tokenId?: string | null;
    userId: string;
    clientType: SessionClientType;
    nowMs?: number;
}): Promise<{ valid: true } | { valid: false; reason: string }> {
    if (!hasUserSessionModel()) {
        return { valid: true };
    }

    const tokenId = params.tokenId?.trim();
    if (!tokenId) {
        return { valid: false, reason: 'Session missing server session identifier' };
    }

    const record = await prisma.userSession.findUnique({
        where: { tokenId },
        select: {
            id: true,
            userId: true,
            clientType: true,
            revokedAt: true,
            lastActiveAt: true,
            expiresAt: true,
        },
    });

    if (!record || record.userId !== params.userId) {
        return { valid: false, reason: 'Session record not found' };
    }

    const nowMs = params.nowMs ?? Date.now();
    if (record.revokedAt) {
        return { valid: false, reason: 'Session has been terminated' };
    }

    if (record.expiresAt.getTime() <= nowMs) {
        await Promise.resolve(
            prisma.userSession.update({
                where: { id: record.id },
                data: { revokedAt: new Date(nowMs) },
            })
        ).catch(() => {});
        return { valid: false, reason: 'Maximum session lifetime exceeded' };
    }

    const effectiveType: SessionClientType =
        record.clientType === 'MOBILE' ? 'MOBILE' : params.clientType;
    const { idleTimeoutMs } = getSessionLimits(effectiveType);

    if (nowMs - record.lastActiveAt.getTime() > idleTimeoutMs) {
        await Promise.resolve(
            prisma.userSession.update({
                where: { id: record.id },
                data: { revokedAt: new Date(nowMs) },
            })
        ).catch(() => {});
        return { valid: false, reason: 'Session expired due to inactivity' };
    }

    if (nowMs - record.lastActiveAt.getTime() >= ACTIVITY_TOUCH_INTERVAL_MS) {
        await Promise.resolve(
            prisma.userSession.update({
                where: { id: record.id },
                data: { lastActiveAt: new Date(nowMs) },
            })
        ).catch(() => {});
    }

    return { valid: true };
}

export async function revokeUserSessionByTokenId(tokenId?: string | null): Promise<void> {
    if (!tokenId || !hasUserSessionModel()) return;
    await Promise.resolve(
        prisma.userSession.updateMany({
            where: { tokenId: tokenId.trim(), revokedAt: null },
            data: { revokedAt: new Date() },
        })
    ).catch(() => {});
}

export async function revokeAllUserSessions(
    userId: string,
    exceptTokenId?: string | null
): Promise<void> {
    if (!hasUserSessionModel()) return;
    await Promise.resolve(
        prisma.userSession.updateMany({
            where: {
                userId,
                revokedAt: null,
                ...(exceptTokenId ? { tokenId: { not: exceptTokenId.trim() } } : {}),
            },
            data: { revokedAt: new Date() },
        })
    ).catch(() => {});
}

export async function listActiveUserSessions(userId: string) {
    if (!hasUserSessionModel()) return [];
    const now = new Date();
    return prisma.userSession.findMany({
        where: {
            userId,
            revokedAt: null,
            expiresAt: { gt: now },
        },
        orderBy: { lastActiveAt: 'desc' },
        select: {
            id: true,
            tokenId: true,
            clientType: true,
            deviceLabel: true,
            ipHash: true,
            lastActiveAt: true,
            expiresAt: true,
            createdAt: true,
        },
    });
}
