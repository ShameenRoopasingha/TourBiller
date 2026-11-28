import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getLiveExchangeRate, convertCurrencyAmount } from '@/lib/exchange-rate';
import { authenticateBearerOrSession, getClientIp } from '@/lib/security';
import { checkDistributedRateLimit } from '@/lib/rate-limit';

const CurrencyCodeSchema = z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/);

export async function GET(req: NextRequest) {
    try {
        const caller = await authenticateBearerOrSession(req);
        if (!caller.authenticated) {
            return NextResponse.json({ success: false, error: caller.error }, { status: caller.status });
        }

        const ip = getClientIp(req);
        const { limited } = await checkDistributedRateLimit(`fx:${caller.companyId}:${ip}`, 60, 60 * 1000);
        if (limited) {
            return NextResponse.json({ success: false, error: 'Rate limit exceeded' }, { status: 429 });
        }

        const { searchParams } = new URL(req.url);
        const fromParsed = CurrencyCodeSchema.safeParse(searchParams.get('from') || 'USD');
        const toParsed = CurrencyCodeSchema.safeParse(searchParams.get('to') || 'LKR');
        if (!fromParsed.success || !toParsed.success) {
            return NextResponse.json({ success: false, error: 'Invalid ISO currency code' }, { status: 400 });
        }
        const from = fromParsed.data;
        const to = toParsed.data;
        const amountStr = searchParams.get('amount');

        if (amountStr !== null) {
            const amount = Number(amountStr);
            if (!Number.isFinite(amount) || amount < 0 || amount > 1e12) {
                return NextResponse.json({ success: false, error: 'Invalid amount' }, { status: 400 });
            }
            const converted = await convertCurrencyAmount(amount, from, to);
            return NextResponse.json({ success: true, ...converted });
        }

        const rateData = await getLiveExchangeRate(from, to);
        return NextResponse.json({ success: true, ...rateData });
    } catch (error) {
        console.error('Error in exchange-rate API:', error);
        return NextResponse.json(
            { success: false, error: 'Failed to retrieve exchange rate' },
            { status: 500 }
        );
    }
}
