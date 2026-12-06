import { NextResponse } from 'next/server';
import { z } from 'zod';
import { auth } from '@/lib/auth';
import { prisma } from '@/lib/prisma';
import { isAdminOrOwnerRole } from '@/lib/crypto-utils';
import { enforceApiRateLimit } from '@/lib/api-rate-limit';

const HeartbeatSchema = z.object({
    deviceId: z.string().trim().min(1).max(128).optional(),
});

export async function POST(request: Request) {
    try {
        const session = await auth();
        const sessionUser = session?.user as
            | { id?: string; companyId?: string; role?: string; deviceId?: string }
            | undefined;

        if (!sessionUser?.id || !sessionUser?.companyId) {
            return NextResponse.json({ active: false, reason: 'UNAUTHENTICATED' }, { status: 401 });
        }

        if (!isAdminOrOwnerRole(sessionUser.role)) {
            return NextResponse.json({ active: true });
        }

        const rl = await enforceApiRateLimit(request, {
            prefix: 'vigil-workstation-heartbeat',
            identifier: sessionUser.id,
            maxAttempts: 120,
            windowMs: 60 * 1000,
        });
        if (rl.limited) return rl.response;

        const rawBody = await request.json().catch(() => ({}));
        const parsed = HeartbeatSchema.safeParse(rawBody);
        const deviceId = (sessionUser.deviceId || (parsed.success ? parsed.data.deviceId : '') || '').trim();

        if (!deviceId) {
            return NextResponse.json({ active: true });
        }

        const ws = await prisma.activeWorkstation.findUnique({
            where: {
                companyId_deviceId: {
                    companyId: sessionUser.companyId,
                    deviceId,
                },
            },
            select: { id: true, status: true },
        });

        if (!ws || ws.status !== 'ACTIVE') {
            return NextResponse.json(
                { active: false, reason: 'WORKSTATION_REVOKED' },
                { status: 401, headers: { 'Cache-Control': 'no-store' } }
            );
        }

        await prisma.activeWorkstation.update({
            where: { id: ws.id },
            data: { lastSeenAt: new Date() },
        });

        return NextResponse.json({ active: true }, { headers: { 'Cache-Control': 'no-store' } });
    } catch (error) {
        console.error('Workstation heartbeat error:', error);
        return NextResponse.json({ active: true });
    }
}
