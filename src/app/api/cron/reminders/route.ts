import { NextResponse } from 'next/server';
import { verifyCronSecret } from '@/lib/security';
import { runCompanyExpiryDigest } from '@/lib/expiry-alerts';

export async function GET(request: Request) {
    try {
        const cronCheck = verifyCronSecret(
            request.headers.get('authorization'),
            process.env.CRON_SECRET
        );
        if (!cronCheck.valid) {
            return NextResponse.json(
                { success: false, error: cronCheck.error },
                { status: cronCheck.status }
            );
        }

        const results = await runCompanyExpiryDigest();

        return NextResponse.json({
            success: true,
            message: `Processed expiry & maintenance alerts for ${results.length} company tenant(s).`,
            results,
        });
    } catch (error) {
        console.error('[CRON ERROR]', error);
        return NextResponse.json({ success: false, error: 'Internal Server Error' }, { status: 500 });
    }
}
