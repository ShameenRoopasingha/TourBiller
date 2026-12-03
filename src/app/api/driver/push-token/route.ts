import { NextResponse } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { authenticateBearerOrSession } from '@/lib/security';
import { enforceApiRateLimit } from '@/lib/api-rate-limit';
import { isValidExpoPushToken } from '@/lib/push-notifications';

const PushTokenBodySchema = z.object({
    pushToken: z.string().trim().max(256).nullable(),
});

export async function POST(req: Request) {
    try {
        const authRes = await authenticateBearerOrSession(req, ['DRIVER']);
        if (!authRes.authenticated) {
            return NextResponse.json({ success: false, error: authRes.error }, { status: authRes.status });
        }

        const rl = await enforceApiRateLimit(req, {
            prefix: 'driver-push-token',
            identifier: authRes.userId,
            maxAttempts: 30,
            windowMs: 60 * 1000,
        });
        if (rl.limited) return rl.response;

        const body = await req.json().catch(() => null);
        const parsed = PushTokenBodySchema.safeParse(body);
        if (!parsed.success) {
            return NextResponse.json({ success: false, error: 'Invalid push token payload' }, { status: 400 });
        }

        const tokenVal = parsed.data.pushToken;
        if (tokenVal !== null && !isValidExpoPushToken(tokenVal)) {
            return NextResponse.json({ success: false, error: 'Invalid Expo push token format' }, { status: 400 });
        }

        await prisma.user.update({
            where: { id: authRes.userId },
            data: {
                expoPushToken: tokenVal,
                expoPushUpdatedAt: new Date(),
            },
        });

        return NextResponse.json({
            success: true,
            registered: Boolean(tokenVal),
        });
    } catch (error) {
        console.error('Driver push-token registration error:', error);
        return NextResponse.json({ success: false, error: 'Failed to update push token' }, { status: 500 });
    }
}
