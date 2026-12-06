import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { addVehicleExpense, getVehicleExpenses } from '@/lib/vehicle-expense-actions';
import { type VehicleExpenseFormData } from '@/lib/validations';
import { enforceApiRateLimit } from '@/lib/api-rate-limit';
import { formatApiErrorResponse } from '@/lib/error-handler';

const CreateVehicleExpenseBodySchema = z.object({
    vehicleNo: z.string().trim().min(1).max(40),
    amount: z.coerce.number().finite().positive().max(100_000_000),
    category: z.string().trim().min(1).max(60),
    description: z.string().trim().max(500).optional().nullable(),
    expenseType: z.enum(['COMPANY', 'DRIVER_OUT_OF_POCKET']).optional(),
    date: z.union([z.string().min(1).max(64), z.date()]).optional(),
    bookingId: z.string().trim().max(100).optional().nullable(),
    driverId: z.string().trim().max(100).optional().nullable(),
});

export async function GET(req: NextRequest) {
    try {
        const rl = await enforceApiRateLimit(req, {
            prefix: 'vigil-vehicle-expenses-get',
            maxAttempts: 60,
            windowMs: 60 * 1000,
        });
        if (rl.limited) return rl.response;

        const params = new URL(req.url).searchParams;
        const result = await getVehicleExpenses(params.get('vehicleNo') || undefined, params.get('bookingId') || undefined);
        return NextResponse.json(result, { status: result.success ? 200 : 400 });
    } catch (error) {
        return formatApiErrorResponse(error, 'Failed to load vehicle expenses');
    }
}

export async function POST(req: NextRequest) {
    try {
        const rl = await enforceApiRateLimit(req, {
            prefix: 'vigil-vehicle-expenses-create',
            maxAttempts: 40,
            windowMs: 60 * 1000,
        });
        if (rl.limited) return rl.response;

        const rawBody = await req.json().catch(() => null);
        const parsed = CreateVehicleExpenseBodySchema.safeParse(rawBody);
        if (!parsed.success) {
            return NextResponse.json(
                { success: false, error: parsed.error.issues[0]?.message || 'Invalid expense payload' },
                { status: 400 }
            );
        }

        const parsedDate = parsed.data.date ? new Date(parsed.data.date) : new Date();
        if (Number.isNaN(parsedDate.getTime())) {
            return NextResponse.json({ success: false, error: 'Invalid expense date' }, { status: 400 });
        }

        const result = await addVehicleExpense({
            ...parsed.data,
            date: parsedDate,
        } as unknown as VehicleExpenseFormData);
        return NextResponse.json(result, { status: result.success ? 200 : 400 });
    } catch (error) {
        return formatApiErrorResponse(error, 'Failed to add vehicle expense');
    }
}