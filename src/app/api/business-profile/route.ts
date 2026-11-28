import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getBusinessProfile, updateBusinessProfile, configureInitialCurrency } from '@/lib/actions';

const CurrencySetupSchema = z.object({
    currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, 'Invalid 3-letter currency code'),
    usdRate: z.coerce.number().positive().max(1_000_000).optional(),
    countryCode: z.string().trim().max(8).optional(),
    countryName: z.string().trim().max(80).optional(),
});

function errorStatusFromResult(error?: string): number {
    const lower = (error || '').toLowerCase();
    if (lower.includes('authenticated') || lower.includes('revoked')) return 401;
    if (lower.includes('unauthorized') || lower.includes('admin') || lower.includes('plan')) return 403;
    return 400;
}

export async function GET() {
    try {
        const result = await getBusinessProfile();
        return NextResponse.json(result, {
            status: result.success ? 200 : errorStatusFromResult(result.error),
        });
    } catch (error) {
        console.error('API error fetching business profile:', error);
        return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 });
    }
}

export async function POST(req: NextRequest) {
    try {
        const rawBody = await req.json().catch(() => null);
        const parsed = CurrencySetupSchema.safeParse(rawBody);
        if (!parsed.success) {
            return NextResponse.json(
                { success: false, error: parsed.error.issues[0]?.message || 'Invalid currency payload' },
                { status: 400 }
            );
        }
        const { currency, usdRate, countryCode, countryName } = parsed.data;
        const result = await configureInitialCurrency(currency, usdRate, countryCode, countryName);
        return NextResponse.json(result, {
            status: result.success ? 200 : errorStatusFromResult(result.error),
        });
    } catch (error) {
        console.error('API error configuring initial currency & country:', error);
        return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 });
    }
}

export async function PUT(req: NextRequest) {
    try {
        const result = await updateBusinessProfile(await req.formData());
        return NextResponse.json(result, {
            status: result.success ? 200 : errorStatusFromResult(result.error),
        });
    } catch (error) {
        console.error('API error updating business profile:', error);
        return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 });
    }
}
