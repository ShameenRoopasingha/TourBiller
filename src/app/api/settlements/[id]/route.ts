import { NextRequest, NextResponse } from 'next/server';
import { deleteDriverSettlement, markSettlementPaid } from '@/lib/settlement-actions';
import { formatApiErrorResponse } from '@/lib/error-handler';

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    try {
        const { id } = await params;
        const body = await req.json().catch(() => ({}));
        const method = body?.paymentMethod === 'BANK_TRANSFER' ? 'BANK_TRANSFER' : 'CASH';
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
