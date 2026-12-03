import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth-guard';
import { runCompanyExpiryDigest } from '@/lib/expiry-alerts';

export async function POST() {
    try {
        const authCheck = await requireAdmin();
        if (!authCheck.authorized) {
            return NextResponse.json({ success: false, error: authCheck.error }, { status: 401 });
        }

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
