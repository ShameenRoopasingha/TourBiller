import { NextRequest, NextResponse } from 'next/server';
import { deleteUser, updateUserCompliance } from '@/lib/user-actions';
import { enforceApiRateLimit } from '@/lib/api-rate-limit';
import { formatApiErrorResponse } from '@/lib/error-handler';

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    try {
        const rl = await enforceApiRateLimit(req, {
            prefix: 'vigil-users-update',
            maxAttempts: 30,
            windowMs: 60 * 1000,
        });
        if (rl.limited) return rl.response;

        const { id } = await params;
        const body = await req.json().catch(() => null);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return NextResponse.json({ success: false, error: 'Invalid compliance payload' }, { status: 400 });
        }
        const result = await updateUserCompliance(id, body);
        return NextResponse.json(result, { status: result.success ? 200 : 400 });
    } catch (error) {
        return formatApiErrorResponse(error, 'Failed to update user');
    }
}

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    try {
        const rl = await enforceApiRateLimit(req, {
            prefix: 'vigil-users-delete',
            maxAttempts: 20,
            windowMs: 15 * 60 * 1000,
        });
        if (rl.limited) return rl.response;

        const { id } = await params;
        const result = await deleteUser(id);
        return NextResponse.json(result, { status: result.success ? 200 : 400 });
    } catch (error) {
        return formatApiErrorResponse(error, 'Failed to delete user');
    }
}
