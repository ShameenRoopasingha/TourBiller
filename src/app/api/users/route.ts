import { NextRequest, NextResponse } from 'next/server';
import { createUser, getUsers } from '@/lib/user-actions';
import { enforceApiRateLimit } from '@/lib/api-rate-limit';
import { formatApiErrorResponse } from '@/lib/error-handler';

export async function GET(req: NextRequest) {
    try {
        const rl = await enforceApiRateLimit(req, {
            prefix: 'vigil-users-list',
            maxAttempts: 60,
            windowMs: 60 * 1000,
        });
        if (rl.limited) return rl.response;

        const result = await getUsers();
        return NextResponse.json(result, { status: result.success ? 200 : 400 });
    } catch (error) {
        return formatApiErrorResponse(error, 'Failed to fetch users');
    }
}

export async function POST(req: NextRequest) {
    try {
        const rl = await enforceApiRateLimit(req, {
            prefix: 'vigil-users-create',
            maxAttempts: 20,
            windowMs: 15 * 60 * 1000,
        });
        if (rl.limited) return rl.response;

        const result = await createUser(await req.formData());
        return NextResponse.json(result, { status: result.success ? 200 : 400 });
    } catch (error) {
        return formatApiErrorResponse(error, 'Failed to create user');
    }
}