'use server';

import { prisma } from '@/lib/prisma';
import { requireAdmin, requireAuth } from '@/lib/auth-guard';
import { revalidateFor } from '@/lib/revalidation';
import { type ActionResult, VehicleExpenseSchema, type VehicleExpense, type VehicleExpenseFormData } from '@/lib/validations';
import { formatActionError } from '@/lib/error-handler';
import { recordAuditLog } from '@/lib/audit';

/**
 * Add a new vehicle expense
 */
export async function addVehicleExpense(data: VehicleExpenseFormData): Promise<ActionResult<string>> {
    const validated = VehicleExpenseSchema.safeParse(data);
    if (!validated.success) {
        return formatActionError(validated.error, 'Invalid expense data');
    }
    const validatedData = validated.data;

    try {
        const authCheck = await requireAuth();
        if (!authCheck.authorized) {
            return { success: false, error: authCheck.error };
        }

        let finalBookingId = validatedData.bookingId || null;
        let finalDriverId = validatedData.driverId || null;

        if (authCheck.role === 'DRIVER') {
            // Verify driver is assigned to this vehicle today
            const today = new Date();
            today.setHours(0, 0, 0, 0);

            const activeBooking = await prisma.booking.findFirst({
                where: {
                    companyId: authCheck.companyId,
                    driverId: authCheck.userId,
                    vehicleNo: validatedData.vehicleNo,
                    status: { in: ['CONFIRMED', 'ONGOING'] },
                    startDate: { lte: new Date() },
                    OR: [
                        { endDate: null },
                        { endDate: { gte: today } }
                    ]
                }
            });

            if (!activeBooking) {
                return { success: false, error: 'Unauthorized: You are not currently assigned to this vehicle.' };
            }

            finalBookingId = activeBooking.id;
            finalDriverId = authCheck.userId;
        } else {
            if (finalBookingId) {
                const ownedBooking = await prisma.booking.findFirst({
                    where: { id: finalBookingId, companyId: authCheck.companyId },
                    select: { id: true },
                });
                if (!ownedBooking) {
                    return { success: false, error: 'Booking not found for this company.' };
                }
            }
            if (finalDriverId) {
                const ownedDriver = await prisma.user.findFirst({
                    where: { id: finalDriverId, companyId: authCheck.companyId },
                    select: { id: true },
                });
                if (!ownedDriver) {
                    return { success: false, error: 'Driver not found for this company.' };
                }
            }
        }

        // Check if vehicle exists in company fleet
        const vehicle = await prisma.vehicle.findUnique({
            where: { companyId_vehicleNo: { companyId: authCheck.companyId, vehicleNo: validatedData.vehicleNo } }
        });

        // Create the expense first (critical operation)
        const created = await prisma.vehicleExpense.create({
            data: {
                companyId: authCheck.companyId,
                vehicleId: vehicle?.id || null,
                vehicleNo: validatedData.vehicleNo,
                amount: validatedData.amount,
                category: validatedData.category,
                description: validatedData.description || null,
                expenseType: validatedData.expenseType || 'COMPANY',
                date: validatedData.date || new Date(),
                bookingId: finalBookingId,
                driverId: finalDriverId,
            },
        });

        // Update vehicle last service mileage if applicable (non-critical)
        try {
            const mileage = vehicle?.currentMileage;

            if (mileage !== undefined && mileage !== null) {
                const updateData: {
                    lastOilChangeMileage?: number;
                    lastFilterChangeMileage?: number;
                    lastWashMileage?: number;
                } = {};
                if (validatedData.category === 'OIL_CHANGE') updateData.lastOilChangeMileage = mileage;
                if (validatedData.category === 'FILTER_CHANGE') updateData.lastFilterChangeMileage = mileage;
                if (validatedData.category === 'BODY_WASH') updateData.lastWashMileage = mileage;
                if (validatedData.category === 'SERVICE') {
                    updateData.lastOilChangeMileage = mileage;
                    updateData.lastFilterChangeMileage = mileage;
                }

                if (Object.keys(updateData).length > 0) {
                    await prisma.vehicle.update({
                        where: { companyId_vehicleNo: { companyId: authCheck.companyId, vehicleNo: validatedData.vehicleNo } },
                        data: updateData,
                    });
                }
            }
        } catch (vehicleError) {
            console.warn('Could not update vehicle maintenance mileage:', vehicleError);
        }

        revalidateFor('vehicle-expenses');
        return { success: true, data: created.id };
    } catch (error) {
        return formatActionError(error, 'Failed to add vehicle expense');
    }
}

/**
 * Get expenses for a vehicle
 */
export async function getVehicleExpenses(vehicleNo?: string, bookingId?: string): Promise<ActionResult<VehicleExpense[]>> {
    try {
        const authCheck = await requireAuth();
        if (!authCheck.authorized) {
            return { success: false, error: authCheck.error };
        }

        const expenses = await prisma.vehicleExpense.findMany({
            where: {
                companyId: authCheck.companyId,
                ...(authCheck.role === 'DRIVER' ? { driverId: authCheck.userId } : {}),
                ...(vehicleNo ? { vehicleNo } : {}),
                ...(bookingId ? { bookingId } : {})
            },
            orderBy: { date: 'desc' },
        });

        const plainExpenses = JSON.parse(JSON.stringify(expenses));
        return { success: true, data: plainExpenses as VehicleExpense[] };
    } catch (error) {
        return formatActionError(error, 'Failed to fetch vehicle expenses');
    }
}

/**
 * Delete a vehicle expense
 */
export async function deleteVehicleExpense(id: string): Promise<ActionResult<boolean>> {
    try {
        const authCheck = await requireAdmin();
        if (!authCheck.authorized) {
            return { success: false, error: authCheck.error };
        }

        const _res = await prisma.vehicleExpense.deleteMany({
            where: { id, companyId: authCheck.companyId },
        });
        if (_res.count === 0) return { success: false, error: 'Record not found or unauthorized' };

        await recordAuditLog({
            companyId: authCheck.companyId,
            actorId: authCheck.userId,
            actorRole: authCheck.role,
            action: 'VEHICLE_EXPENSE_DELETED',
            resourceType: 'VehicleExpense',
            resourceId: id,
            metadata: { deletedCount: _res.count },
        });

        revalidateFor('vehicle-expenses');
        return { success: true, data: true };
    } catch (error) {
        return formatActionError(error, 'Failed to delete vehicle expense');
    }
}

