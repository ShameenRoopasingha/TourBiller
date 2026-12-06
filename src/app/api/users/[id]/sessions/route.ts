import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requireAdmin } from '@/lib/auth-guard';
import { enforceApiRateLimit } from '@/lib/api-rate-limit';
import { revokeAllUserSessions } from '@/lib/sessions';
import { recordSecurityEvent } from '@/lib/audit';
import { getClientIp } from '@/lib/security';

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
    const authCheck = await requireAdmin();
    if (!authCheck.authorized) {
        return NextResponse.json(
            { success: false, error: authCheck.error },
            { status: authCheck.error === 'Unauthorized' ? 401 : 403 }
        );
    }

    const rl = await enforceApiRateLimit(req, {
        prefix: 'vigil-admin-revoke-user-sessions',
        identifier: authCheck.userId,
        maxAttempts: 20,
        windowMs: 15 * 60 * 1000,
    });
    if (rl.limited) return rl.response;

    const { id } = await params;
    const ip = getClientIp(req);

    const target = await prisma.user.findUnique({
        where: { id },
        select: { id: true, companyId: true, role: true },
    });

    if (!target || target.companyId !== authCheck.companyId) {
        await recordSecurityEvent({
            event: 'ADMIN_FORCE_LOGOUT_DENIED',
            outcome: 'DENIED',
            severity: 'WARN',
            companyId: authCheck.companyId,
            actorId: authCheck.userId,
            actorRole: authCheck.role,
            resourceType: 'User',
            resourceId: id,
            ipAddress: ip,
            reason: 'target_not_found_or_cross_tenant',
        });
        return NextResponse.json({ success: false, error: 'User not found' }, { status: 404 });
    }

    await prisma.user.update({
        where: { id: target.id },
        data: { tokenVersion: { increment: 1 } },
    });
    await revokeAllUserSessions(target.id);

    await prisma.activeWorkstation.updateMany({
        where: { userId: target.id, companyId: authCheck.companyId, status: 'ACTIVE' },
        data: { status: 'REVOKED', revokedAt: new Date() },
    });

    await recordSecurityEvent({
        event: 'ADMIN_FORCE_LOGOUT',
        outcome: 'SUCCESS',
        companyId: authCheck.companyId,
        actorId: authCheck.userId,
        actorRole: authCheck.role,
        resourceType: 'User',
        resourceId: target.id,
        ipAddress: ip,
    });

    return NextResponse.json({ success: true }, { headers: { 'Cache-Control': 'no-store' } });
}
