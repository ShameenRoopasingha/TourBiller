import { NextResponse } from 'next/server';
import { z } from 'zod';
import { requireAuth } from '@/lib/auth-guard';
import { enforceApiRateLimit } from '@/lib/api-rate-limit';
import { prisma } from '@/lib/prisma';
import { listActiveUserSessions, revokeAllUserSessions } from '@/lib/sessions';
import { recordSecurityEvent } from '@/lib/audit';
import { getClientIp } from '@/lib/security';

const revokeSessionSchema = z.object({
    sessionId: z.string().trim().min(1).max(128).optional(),
    revokeAllOthers: z.boolean().optional(),
});

export async function GET(req: Request) {
    const authCheck = await requireAuth();
    if (!authCheck.authorized) {
        return NextResponse.json({ success: false, error: authCheck.error }, { status: 401 });
    }

    const rl = await enforceApiRateLimit(req, {
        prefix: 'vigil-profile-sessions-list',
        identifier: authCheck.userId,
        maxAttempts: 30,
        windowMs: 15 * 60 * 1000,
    });
    if (rl.limited) return rl.response;

    const sessions = await listActiveUserSessions(authCheck.userId);
    return NextResponse.json(
        {
            success: true,
            sessions: sessions.map((s) => ({
                id: s.id,
                clientType: s.clientType,
                deviceLabel: s.deviceLabel || (s.clientType === 'MOBILE' ? 'Mobile App' : 'Web Browser'),
                lastActiveAt: s.lastActiveAt.toISOString(),
                expiresAt: s.expiresAt.toISOString(),
                createdAt: s.createdAt.toISOString(),
                isCurrent: Boolean(authCheck.sessionId && s.tokenId === authCheck.sessionId),
            })),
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
        prefix: 'vigil-profile-sessions-revoke',
        identifier: authCheck.userId,
        maxAttempts: 20,
        windowMs: 15 * 60 * 1000,
    });
    if (rl.limited) return rl.response;

    const url = new URL(req.url);
    const querySessionId = url.searchParams.get('id')?.trim() || undefined;
    const rawBody = await req.json().catch(() => null);
    const parsed = revokeSessionSchema.safeParse(
        rawBody && typeof rawBody === 'object' ? rawBody : { sessionId: querySessionId }
    );

    if (!parsed.success) {
        return NextResponse.json({ success: false, error: 'Invalid session revocation request' }, { status: 400 });
    }

    const targetId = parsed.data.sessionId || querySessionId;
    const ip = getClientIp(req);

    if (parsed.data.revokeAllOthers) {
        await revokeAllUserSessions(authCheck.userId, authCheck.sessionId ?? undefined);
        await recordSecurityEvent({
            event: 'USER_REVOKED_OTHER_SESSIONS',
            outcome: 'SUCCESS',
            companyId: authCheck.companyId,
            actorId: authCheck.userId,
            actorRole: authCheck.role,
            resourceType: 'UserSession',
            resourceId: authCheck.userId,
            ipAddress: ip,
        });
        return NextResponse.json({ success: true }, { headers: { 'Cache-Control': 'no-store' } });
    }

    if (!targetId) {
        return NextResponse.json({ success: false, error: 'Session ID is required' }, { status: 400 });
    }

    const sessionRow = await prisma.userSession.findUnique({
        where: { id: targetId },
        select: { id: true, userId: true, revokedAt: true },
    });

    if (!sessionRow || sessionRow.userId !== authCheck.userId) {
        return NextResponse.json({ success: false, error: 'Session not found' }, { status: 404 });
    }

    if (!sessionRow.revokedAt) {
        await prisma.userSession.update({
            where: { id: sessionRow.id },
            data: { revokedAt: new Date() },
        });
    }

    await recordSecurityEvent({
        event: 'USER_SESSION_REVOKED',
        outcome: 'SUCCESS',
        companyId: authCheck.companyId,
        actorId: authCheck.userId,
        actorRole: authCheck.role,
        resourceType: 'UserSession',
        resourceId: sessionRow.id,
        ipAddress: ip,
    });

    return NextResponse.json({ success: true }, { headers: { 'Cache-Control': 'no-store' } });
}
