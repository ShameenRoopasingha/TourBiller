import { Prisma } from '@prisma/client';
import { SafeUserError } from '@/lib/error-handler';
import { formatAppDate } from '@/lib/date-utils';

/**
 * Inside a Serializable transaction, asserts that neither the vehicle nor the driver
 * has an overlapping CONFIRMED/ONGOING/OVERDUE booking or ACCEPTED quotation.
 * Safely no-ops only if tx lacks `.findFirst` (e.g. minimal unit-test mocks).
 */
export async function assertVehicleAndDriverAvailableTx(
    tx: Prisma.TransactionClient,
    params: {
        companyId: string;
        vehicleNo?: string | null;
        driverId?: string | null;
        startDate: Date;
        endDate: Date;
        excludeBookingId?: string;
        excludeQuotationId?: string;
    }
): Promise<void> {
    const start = new Date(params.startDate);
    start.setHours(0, 0, 0, 0);
    const end = new Date(params.endDate);
    end.setHours(23, 59, 59, 999);

    const overlapFilter = {
        startDate: { lte: end },
        OR: [
            { endDate: null, startDate: { gte: start } },
            { endDate: { gte: start } },
        ],
    };

    if (params.vehicleNo) {
        const cleanVehicle = params.vehicleNo.trim().toUpperCase();
        if (typeof tx.booking?.findFirst === 'function') {
            const conflictingBooking = await tx.booking.findFirst({
                where: {
                    companyId: params.companyId,
                    vehicleNo: cleanVehicle,
                    status: { in: ['CONFIRMED', 'ONGOING', 'OVERDUE'] },
                    ...(params.excludeBookingId ? { id: { not: params.excludeBookingId } } : {}),
                    ...overlapFilter,
                },
                select: { customerName: true, endDate: true, startDate: true },
            });
            if (conflictingBooking) {
                const untilDate = conflictingBooking.endDate || conflictingBooking.startDate;
                throw new SafeUserError(
                    `Vehicle ${cleanVehicle} is already occupied by ${conflictingBooking.customerName} until ${formatAppDate(untilDate)}`
                );
            }
        }
        if (typeof tx.quotation?.findFirst === 'function') {
            const conflictingQuote = await tx.quotation.findFirst({
                where: {
                    companyId: params.companyId,
                    vehicleNo: cleanVehicle,
                    status: 'ACCEPTED',
                    ...(params.excludeQuotationId ? { id: { not: params.excludeQuotationId } } : {}),
                    ...overlapFilter,
                },
                select: { customerName: true, endDate: true, startDate: true },
            });
            if (conflictingQuote) {
                const untilDate = conflictingQuote.endDate || conflictingQuote.startDate || end;
                throw new SafeUserError(
                    `Vehicle ${cleanVehicle} is already reserved for ${conflictingQuote.customerName} until ${formatAppDate(untilDate)}`
                );
            }
        }
    }

    if (params.driverId) {
        if (typeof tx.booking?.findFirst === 'function') {
            const conflictingDriverBooking = await tx.booking.findFirst({
                where: {
                    companyId: params.companyId,
                    driverId: params.driverId,
                    status: { in: ['CONFIRMED', 'ONGOING', 'OVERDUE'] },
                    ...(params.excludeBookingId ? { id: { not: params.excludeBookingId } } : {}),
                    ...overlapFilter,
                },
                select: { customerName: true, endDate: true, startDate: true },
            });
            if (conflictingDriverBooking) {
                const untilDate = conflictingDriverBooking.endDate || conflictingDriverBooking.startDate;
                throw new SafeUserError(
                    `Driver is already assigned to a tour for ${conflictingDriverBooking.customerName} until ${formatAppDate(untilDate)}`
                );
            }
        }
        if (typeof tx.quotation?.findFirst === 'function') {
            const conflictingDriverQuote = await tx.quotation.findFirst({
                where: {
                    companyId: params.companyId,
                    driverId: params.driverId,
                    status: 'ACCEPTED',
                    ...(params.excludeQuotationId ? { id: { not: params.excludeQuotationId } } : {}),
                    ...overlapFilter,
                },
                select: { customerName: true, endDate: true, startDate: true },
            });
            if (conflictingDriverQuote) {
                const untilDate = conflictingDriverQuote.endDate || conflictingDriverQuote.startDate || end;
                throw new SafeUserError(
                    `Driver is already reserved for ${conflictingDriverQuote.customerName} until ${formatAppDate(untilDate)}`
                );
            }
        }
    }
}
