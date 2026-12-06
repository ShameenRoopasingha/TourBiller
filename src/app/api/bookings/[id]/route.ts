import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { cancelBooking, getBookingById, updateBookingDates } from '@/lib/booking-actions';
import { formatApiErrorResponse } from '@/lib/error-handler';
import { enforceApiRateLimit } from '@/lib/api-rate-limit';

const UpdateBookingDatesSchema = z.object({
    startDate: z.union([z.string().min(1).max(64), z.date()]),
    endDate: z.union([z.string().min(1).max(64), z.date()]).optional().nullable(),
});

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    try {
        const { id } = await params;
        const result = await getBookingById(id);
        return NextResponse.json(result, { status: result.success ? 200 : 404 });
    } catch (error) {
        return formatApiErrorResponse(error, 'Error fetching booking');
    }
}

export async function PATCH(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    try {
        const { id } = await params;
        const result = await cancelBooking(id);
        return NextResponse.json(result, { status: result.success ? 200 : 400 });
    } catch (error) {
        return formatApiErrorResponse(error, 'Error cancelling booking');
    }
}

export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    try {
        const rl = await enforceApiRateLimit(req, {
            prefix: 'vigil-booking-update',
            maxAttempts: 60,
            windowMs: 60 * 1000,
        });
        if (rl.limited) return rl.response;

        const { id } = await params;
        const rawBody = await req.json().catch(() => null);
        const parsed = UpdateBookingDatesSchema.safeParse(rawBody);
        if (!parsed.success) {
            return NextResponse.json(
                { success: false, error: parsed.error.issues[0]?.message || 'Invalid booking date payload' },
                { status: 400 }
            );
        }
        const result = await updateBookingDates(id, {
            startDate: new Date(parsed.data.startDate),
            endDate: parsed.data.endDate ? new Date(parsed.data.endDate) : null,
        });
        return NextResponse.json(result, { status: result.success ? 200 : 400 });
    } catch (error) {
        return formatApiErrorResponse(error, 'Error updating tour dates');
    }
}
