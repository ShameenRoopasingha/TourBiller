import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { deleteDriverSettlement, markSettlementPaid } from '@/lib/settlement-actions';
import { formatApiErrorResponse } from '@/lib/error-handler';
import { enforceApiRateLimit } from '@/lib/api-rate-limit';

const SettlementPatchSchema = z.object({
    paymentMethod: z.enum(['CASH', 'BANK_TRANSFER']).optional(),
});

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    try {
        const rl = await enforceApiRateLimit(req, {
            prefix: 'vigil-settlement-update',
            maxAttempts: 40,
            windowMs: 60 * 1000,
        });
        if (rl.limited) return rl.response;

        const { id } = await params;
        const body = await req.json().catch(() => ({}));
        const parsed = SettlementPatchSchema.safeParse(body);
        if (!parsed.success) {
            return NextResponse.json({ success: false, error: 'Invalid settlement payment method' }, { status: 400 });
        }
        const method = parsed.data.paymentMethod === 'BANK_TRANSFER' ? 'BANK_TRANSFER' : 'CASH';
        const result = await markSettlementPaid(id, method);
        return NextResponse.json(result, { status: result.success ? 200 : 400 });
    } catch (error) {
        return formatApiErrorResponse(error, 'Failed to update settlement');
    }
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    try {
        const { id } = await params;
        const result = await deleteDriverSettlement(id);
        return NextResponse.json(result, { status: result.success ? 200 : 400 });
    } catch (error) {
        return formatApiErrorResponse(error, 'Failed to delete settlement');
    }
}
