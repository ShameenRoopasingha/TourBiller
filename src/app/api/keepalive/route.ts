import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { checkDistributedRateLimit } from '@/lib/rate-limit';
import { getClientIp } from '@/lib/security';

/**
 * Keepalive endpoint — performs a lightweight DB ping to prevent
 * Supabase free-tier from pausing after 7 days of inactivity.
 */
export async function GET(req?: Request) {
    try {
        if (req) {
            const ip = getClientIp(req);
            const { limited } = await checkDistributedRateLimit(`keepalive:${ip}`, 30, 60 * 1000);
            if (limited) {
                return NextResponse.json(
                    { status: 'error', message: 'Too many requests' },
                    { status: 429 }
                );
            }
        }

        await prisma.$queryRaw`SELECT 1`;
        return NextResponse.json({
            status: 'ok',
            timestamp: new Date().toISOString(),
        });
    } catch (error) {
        console.error('Keepalive ping failed:', error);
        return NextResponse.json(
            { status: 'error', message: 'Database ping failed' },
            { status: 500 }
        );
    }
}
