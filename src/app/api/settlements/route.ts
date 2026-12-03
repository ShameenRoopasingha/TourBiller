import { NextRequest, NextResponse } from 'next/server';
import { createDriverSettlement, getDriverSettlementsWorkspace } from '@/lib/settlement-actions';
import { formatApiErrorResponse } from '@/lib/error-handler';

export async function GET() {
    try {
        const result = await getDriverSettlementsWorkspace();
        return NextResponse.json(result, { status: result.success ? 200 : 401 });
    } catch (error) {
        return formatApiErrorResponse(error, 'Failed to fetch driver settlements');
    }
}

export async function POST(req: NextRequest) {
    try {
        const body = await req.json();
        const result = await createDriverSettlement(body);
        return NextResponse.json(result, { status: result.success ? 201 : 400 });
    } catch (error) {
        return formatApiErrorResponse(error, 'Failed to create driver settlement');
    }
}
