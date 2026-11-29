jest.mock('@/lib/prisma', () => ({
    prisma: {
        $queryRaw: jest.fn().mockResolvedValue([{ '?column?': 1 }]),
    },
}));

jest.mock('@/lib/rate-limit', () => ({
    checkDistributedRateLimit: jest.fn().mockResolvedValue({ limited: false }),
}));

import { GET } from '@/app/api/keepalive/route';
import { prisma } from '@/lib/prisma';
import { checkDistributedRateLimit } from '@/lib/rate-limit';

describe('M-6: /api/keepalive secret & rate-limit behavior', () => {
    const origKeepaliveSecret = process.env.KEEPALIVE_SECRET;
    const origCronSecret = process.env.CRON_SECRET;

    beforeEach(() => {
        jest.clearAllMocks();
        delete process.env.KEEPALIVE_SECRET;
        delete process.env.CRON_SECRET;
    });

    afterAll(() => {
        if (origKeepaliveSecret === undefined) delete process.env.KEEPALIVE_SECRET;
        else process.env.KEEPALIVE_SECRET = origKeepaliveSecret;
        if (origCronSecret === undefined) delete process.env.CRON_SECRET;
        else process.env.CRON_SECRET = origCronSecret;
    });

    it('rejects unauthenticated requests when KEEPALIVE_SECRET is set', async () => {
        process.env.KEEPALIVE_SECRET = 'super_keepalive_secret_123';

        const req = new Request('https://vigil.bitgard.tech/api/keepalive');
        const res = await GET(req);

        expect(res.status).toBe(401);
        expect(prisma.$queryRaw).not.toHaveBeenCalled();
    });

    it('accepts valid Bearer token when KEEPALIVE_SECRET is set and skips IP rate limiting', async () => {
        process.env.KEEPALIVE_SECRET = 'super_keepalive_secret_123';

        const req = new Request('https://vigil.bitgard.tech/api/keepalive', {
            headers: { authorization: 'Bearer super_keepalive_secret_123' },
        });
        const res = await GET(req);
        const body = await res.json();

        expect(res.status).toBe(200);
        expect(body.status).toBe('ok');
        expect(checkDistributedRateLimit).not.toHaveBeenCalled();
        expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    });

    it('allows unauthenticated uptime pings via IP rate limiter when KEEPALIVE_SECRET is unset', async () => {
        process.env.CRON_SECRET = 'vercel_cron_secret_123';

        const req = new Request('https://vigil.bitgard.tech/api/keepalive', {
            headers: { 'x-real-ip': '203.0.113.10' },
        });
        const res = await GET(req);

        expect(res.status).toBe(200);
        expect(checkDistributedRateLimit).toHaveBeenCalledWith('keepalive:203.0.113.10', 30, 60000);
        expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    });

    it('lets valid CRON_SECRET bypass IP rate limiting when KEEPALIVE_SECRET is unset', async () => {
        process.env.CRON_SECRET = 'vercel_cron_secret_123';

        const req = new Request('https://vigil.bitgard.tech/api/keepalive', {
            headers: { authorization: 'Bearer vercel_cron_secret_123' },
        });
        const res = await GET(req);

        expect(res.status).toBe(200);
        expect(checkDistributedRateLimit).not.toHaveBeenCalled();
        expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    });
});
