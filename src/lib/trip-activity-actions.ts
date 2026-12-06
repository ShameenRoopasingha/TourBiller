'use server';

import { prisma } from '@/lib/prisma';
import { requireAuth } from '@/lib/auth-guard';
import { type ActionResult, type TripActivity, type TripActivityType, TripActivityLogSchema } from '@/lib/validations';
import { formatActionError } from '@/lib/error-handler';
import { isAdminOrOwnerRole } from '@/lib/crypto-utils';

/**
 * Log a trip activity (driver only, must have active booking)
 */
export async function logTripActivity(
    bookingId: string,
    type: TripActivityType,
    note?: string,
    expenseId?: string
): Promise<ActionResult<string>> {
    try {
        const parsed = TripActivityLogSchema.safeParse({ bookingId, type, note, expenseId });
        if (!parsed.success) {
            return formatActionError(parsed.error, 'Invalid trip activity payload');
        }

        const authCheck = await requireAuth();
        if (!authCheck.authorized) {
            return { success: false, error: authCheck.error };
        }

        if (authCheck.role !== 'DRIVER' && !isAdminOrOwnerRole(authCheck.role)) {
            return { success: false, error: 'Unauthorized' };
        }

        // Verify the booking belongs to the caller's tenant and (for drivers) is actively assigned to them
        const booking = await prisma.booking.findFirst({
            where: {
                id: bookingId,
                companyId: authCheck.companyId,
                ...(isAdminOrOwnerRole(authCheck.role)
                    ? {}
                    : {
                          driverId: authCheck.userId,
                          status: { in: ['CONFIRMED', 'ONGOING'] },
                      }),
            },
            select: { id: true },
        });

        if (!booking) {
            return { success: false, error: 'Booking not found or not assigned to you.' };
        }

        if (expenseId) {
            const ownedExpense = await prisma.vehicleExpense.findFirst({
                where: { id: expenseId, companyId: authCheck.companyId },
                select: { id: true },
            });
            if (!ownedExpense) {
                return { success: false, error: 'Referenced expense not found.' };
            }
        }

        const activity = await prisma.tripActivity.create({
            data: {
                companyId: authCheck.companyId,
                bookingId,
                driverId: authCheck.userId,
                type,
                note: note || null,
                expenseId: expenseId || null,
            },
        });

        return { success: true, data: activity.id };
    } catch (error) {
        return formatActionError(error, 'Failed to log activity');
    }
}

/**
 * Get trip activities for a specific booking
 */
export async function getTripActivities(bookingId: string): Promise<ActionResult<TripActivity[]>> {
    try {
        const authCheck = await requireAuth();
        if (!authCheck.authorized) {
            return { success: false, error: authCheck.error };
        }



        if (authCheck.role === 'DRIVER') {
            const assignedBooking = await prisma.booking.findFirst({
                where: {
                    id: bookingId,
                    companyId: authCheck.companyId,
                    driverId: authCheck.userId,
                },
                select: { id: true },
            });
            if (!assignedBooking) {
                return { success: false, error: 'Forbidden: Booking not assigned to you.' };
            }
        } else if (!isAdminOrOwnerRole(authCheck.role)) {
            return { success: false, error: 'Unauthorized' };
        }

        const activities = await prisma.tripActivity.findMany({
            where: { bookingId, companyId: authCheck.companyId },
            orderBy: { timestamp: 'desc' },
        });

        const plain = JSON.parse(JSON.stringify(activities));
        return { success: true, data: plain as TripActivity[] };
    } catch (error) {
        return formatActionError(error, 'Failed to fetch activities');
    }
}

export interface TourHistoryBooking {
    id: string;
    vehicleNo: string;
    customerName: string;
    destination: string | null;
    startDate: string;
    endDate: string | null;
    status: string;
    notes: string | null;
}

/**
 * Get upcoming and completed tours for a driver
 */
export async function getDriverTourHistory(
    type: 'upcoming' | 'completed'
): Promise<ActionResult<TourHistoryBooking[]>> {
    try {
        const authCheck = await requireAuth();
        if (!authCheck.authorized) {
            return { success: false, error: authCheck.error };
        }

        const today = new Date();
        today.setHours(0, 0, 0, 0);

        let bookings;
        if (type === 'upcoming') {
            bookings = await prisma.booking.findMany({
                where: {
                    companyId: authCheck.companyId,
                    driverId: authCheck.userId,
                    status: 'CONFIRMED',
                    startDate: { gt: new Date() },
                },
                orderBy: { startDate: 'asc' },
                take: 20,
            });
        } else {
            bookings = await prisma.booking.findMany({
                where: {
                    companyId: authCheck.companyId,
                    driverId: authCheck.userId,
                    status: 'COMPLETED',
                },
                orderBy: { startDate: 'desc' },
                take: 20,
            });
        }

        const plain = JSON.parse(JSON.stringify(bookings));
        return { success: true, data: plain as TourHistoryBooking[] };
    } catch (error) {
        return formatActionError(error, 'Failed to fetch tour history');
    }
}
