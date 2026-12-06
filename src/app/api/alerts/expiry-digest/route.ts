import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth-guard';
import { runCompanyExpiryDigest } from '@/lib/expiry-alerts';
import { enforceApiRateLimit } from '@/lib/api-rate-limit';

export async function POST(req: Request) {
    try {
        const authCheck = await requireAdmin();
        if (!authCheck.authorized) {
            return NextResponse.json({ success: false, error: authCheck.error }, { status: 401 });
        }

        const rl = await enforceApiRateLimit(req, {
            prefix: 'vigil-expiry-digest',
            identifier: authCheck.companyId,
            maxAttempts: 10,
            windowMs: 15 * 60 * 1000,
        });
        if (rl.limited) return rl.response;

        const results = await runCompanyExpiryDigest(authCheck.companyId);
        return NextResponse.json({
            success: true,
            data: results[0] || { alertCount: 0, emailDelivered: false, channel: 'none', driverPushesSent: 0 },
        });
    } catch (error) {
        console.error('Manual expiry digest error:', error);
        return NextResponse.json({ success: false, error: 'Failed to run expiry digest' }, { status: 500 });
    }
}
