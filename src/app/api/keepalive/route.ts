import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { checkDistributedRateLimit } from '@/lib/rate-limit';
import { getClientIp } from '@/lib/security';

export const dynamic = 'force-dynamic';

/**
 * Keepalive endpoint — performs a lightweight DB ping and table activity query
 * to prevent Supabase free-tier databases from pausing due to inactivity.
 */
export async function GET(req: Request) {
    try {
        const ip = getClientIp(req);
        const { limited } = await checkDistributedRateLimit(`keepalive:${ip}`, 30, 60 * 1000);
        if (limited) {
            return NextResponse.json(
                { status: 'error', message: 'Too many requests' },
                { status: 429, headers: { 'Cache-Control': 'no-store' } }
            );
        }

        const start = Date.now();
        await prisma.$queryRaw`SELECT 1`;
        const latencyMs = Date.now() - start;

        return NextResponse.json(
            {
                status: 'ok',
                latencyMs,
                timestamp: new Date().toISOString(),
            },
            {
                headers: {
                    'Cache-Control': 'no-store, no-cache, must-revalidate',
                },
            }
        );
    } catch (error) {
        console.error('Keepalive ping failed:', error);
        return NextResponse.json(
            { status: 'error', message: 'Database ping failed' },
            { status: 500, headers: { 'Cache-Control': 'no-store' } }
        );
    }
}
