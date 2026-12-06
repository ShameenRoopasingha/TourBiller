import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { convertQuotationToBooking } from '@/lib/quotation-actions';
import { formatApiErrorResponse } from '@/lib/error-handler';
import { enforceApiRateLimit } from '@/lib/api-rate-limit';

const ConvertQuotationSchema = z.object({
    driverId: z.string().trim().min(1).max(100).optional(),
}).optional();

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    try {
        const rl = await enforceApiRateLimit(req, {
            prefix: 'vigil-quotation-convert',
            maxAttempts: 30,
            windowMs: 60 * 1000,
        });
        if (rl.limited) return rl.response;

        const { id } = await params;
        let driverId: string | undefined = undefined;
        const rawText = await req.text().catch(() => '');
        if (rawText.trim()) {
            let parsedJson: unknown;
            try {
                parsedJson = JSON.parse(rawText);
            } catch {
                return NextResponse.json({ success: false, error: 'Invalid JSON request payload' }, { status: 400 });
            }
            const parsed = ConvertQuotationSchema.safeParse(parsedJson);
            if (!parsed.success) {
                return NextResponse.json(
                    { success: false, error: parsed.error.issues[0]?.message || 'Invalid conversion payload' },
                    { status: 400 }
                );
            }
            driverId = parsed.data?.driverId;
        }
        const result = await convertQuotationToBooking(id, driverId);
        return NextResponse.json(result, { status: result.success ? 200 : 400 });
    } catch (error) {
        return formatApiErrorResponse(error, 'Failed to convert quotation to booking');
    }
}