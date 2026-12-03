'use server';

import { prisma } from '@/lib/prisma';
import { requireAdmin } from '@/lib/auth-guard';
import { DriverSettlementCreateSchema, type ActionResult } from '@/lib/validations';
import { formatActionError } from '@/lib/error-handler';
import { recordAuditLog } from '@/lib/audit';
import { revalidatePath } from 'next/cache';

export type DriverSettlementRow = {
    id: string;
    driverId: string;
    driverName: string;
    driverEmail: string;
    bookingId: string | null;
    bookingCustomer: string | null;
    bookingVehicleNo: string | null;
    periodStart: Date;
    periodEnd: Date;
    tripDays: number;
    nightHalts: number;
    dailyBattaRate: number;
    nightHaltRate: number;
    commissionAmount: number;
    extraAllowance: number;
    advanceDeducted: number;
    grossAmount: number;
    netPayable: number;
    status: string;
    paidAt: Date | null;
    paymentMethod: string | null;
    notes: string | null;
    createdAt: Date;
};

export type SettlementsWorkspaceData = {
    settlements: DriverSettlementRow[];
    drivers: { id: string; name: string; email: string }[];
    recentBookings: {
        id: string;
        customerName: string;
        vehicleNo: string;
        driverId: string | null;
        startDate: Date;
        endDate: Date | null;
        status: string;
    }[];
    currency: string;
    companyName: string;
};

export async function getDriverSettlementsWorkspace(): Promise<ActionResult<SettlementsWorkspaceData>> {
    try {
        const authCheck = await requireAdmin();
        if (!authCheck.authorized) {
            return { success: false, error: authCheck.error };
        }
        const companyId = authCheck.companyId;

        const [rows, drivers, recentBookings, company] = await Promise.all([
            prisma.driverSettlement.findMany({
                where: { companyId },
                include: {
                    driver: { select: { name: true, email: true } },
                    booking: { select: { customerName: true, vehicleNo: true } },
                },
                orderBy: { createdAt: 'desc' },
                take: 200,
            }),
            prisma.user.findMany({
                where: { companyId, role: 'DRIVER' },
                select: { id: true, name: true, email: true },
                orderBy: { name: 'asc' },
            }),
            prisma.booking.findMany({
                where: { companyId, status: { in: ['CONFIRMED', 'ONGOING', 'COMPLETED'] } },
                select: {
                    id: true,
                    customerName: true,
                    vehicleNo: true,
                    driverId: true,
                    startDate: true,
                    endDate: true,
                    status: true,
                },
                orderBy: { startDate: 'desc' },
                take: 60,
            }),
            prisma.businessProfile.findUnique({
                where: { id: companyId },
                select: { currency: true, companyName: true },
            }),
        ]);

        return {
            success: true,
            data: {
                settlements: rows.map((r) => ({
                    id: r.id,
                    driverId: r.driverId,
                    driverName: r.driver.name,
                    driverEmail: r.driver.email,
                    bookingId: r.bookingId,
                    bookingCustomer: r.booking?.customerName || null,
                    bookingVehicleNo: r.booking?.vehicleNo || null,
                    periodStart: r.periodStart,
                    periodEnd: r.periodEnd,
                    tripDays: r.tripDays,
                    nightHalts: r.nightHalts,
                    dailyBattaRate: r.dailyBattaRate,
                    nightHaltRate: r.nightHaltRate,
                    commissionAmount: r.commissionAmount,
                    extraAllowance: r.extraAllowance,
                    advanceDeducted: r.advanceDeducted,
                    grossAmount: r.grossAmount,
                    netPayable: r.netPayable,
                    status: r.status,
                    paidAt: r.paidAt,
                    paymentMethod: r.paymentMethod,
                    notes: r.notes,
                    createdAt: r.createdAt,
                })),
                drivers,
                recentBookings,
                currency: company?.currency || 'LKR',
                companyName: company?.companyName || 'Vigil Fleet Operations',
            },
        };
    } catch (error) {
        return formatActionError(error, 'Failed to load driver settlements');
    }
}

export async function createDriverSettlement(rawInput: unknown): Promise<ActionResult<string>> {
    try {
        const authCheck = await requireAdmin();
        if (!authCheck.authorized) {
            return { success: false, error: authCheck.error };
        }
        const companyId = authCheck.companyId;

        const parsed = DriverSettlementCreateSchema.safeParse(rawInput);
        if (!parsed.success) {
            return { success: false, error: parsed.error.issues[0]?.message || 'Invalid settlement details' };
        }

        const data = parsed.data;
        const driver = await prisma.user.findFirst({
            where: { id: data.driverId, companyId, role: 'DRIVER' },
            select: { id: true, name: true },
        });
        if (!driver) {
            return { success: false, error: 'Driver not found in this company' };
        }

        if (data.bookingId) {
            const booking = await prisma.booking.findFirst({
                where: { id: data.bookingId, companyId },
                select: { id: true },
            });
            if (!booking) {
                return { success: false, error: 'Linked booking not found in this company' };
            }
        }

        const grossAmount = Number(
            (
                data.tripDays * data.dailyBattaRate +
                data.nightHalts * data.nightHaltRate +
                data.commissionAmount +
                data.extraAllowance
            ).toFixed(2)
        );
        const netPayable = Number(Math.max(0, grossAmount - data.advanceDeducted).toFixed(2));

        const created = await prisma.driverSettlement.create({
            data: {
                companyId,
                driverId: driver.id,
                bookingId: data.bookingId || null,
                periodStart: data.periodStart,
                periodEnd: data.periodEnd,
                tripDays: data.tripDays,
                nightHalts: data.nightHalts,
                dailyBattaRate: data.dailyBattaRate,
                nightHaltRate: data.nightHaltRate,
                commissionAmount: data.commissionAmount,
                extraAllowance: data.extraAllowance,
                advanceDeducted: data.advanceDeducted,
                grossAmount,
                netPayable,
                notes: data.notes || null,
                createdById: authCheck.userId,
            },
        });

        await recordAuditLog({
            companyId,
            actorId: authCheck.userId,
            actorRole: authCheck.role,
            action: 'DRIVER_SETTLEMENT_CREATED',
            resourceType: 'DriverSettlement',
            resourceId: created.id,
            metadata: { driverId: driver.id, driverName: driver.name, grossAmount, netPayable },
        });

        revalidatePath('/settlements');
        return { success: true, data: created.id };
    } catch (error) {
        return formatActionError(error, 'Failed to create driver settlement');
    }
}

export async function markSettlementPaid(
    id: string,
    paymentMethod: 'CASH' | 'BANK_TRANSFER' = 'CASH'
): Promise<ActionResult<void>> {
    try {
        const authCheck = await requireAdmin();
        if (!authCheck.authorized) {
            return { success: false, error: authCheck.error };
        }

        const updated = await prisma.driverSettlement.updateMany({
            where: { id, companyId: authCheck.companyId, status: 'PENDING' },
            data: {
                status: 'PAID',
                paidAt: new Date(),
                paymentMethod,
            },
        });

        if (updated.count === 0) {
            return { success: false, error: 'Pending settlement not found or already settled' };
        }

        await recordAuditLog({
            companyId: authCheck.companyId,
            actorId: authCheck.userId,
            actorRole: authCheck.role,
            action: 'DRIVER_SETTLEMENT_PAID',
            resourceType: 'DriverSettlement',
            resourceId: id,
            metadata: { paymentMethod },
        });

        revalidatePath('/settlements');
        return { success: true };
    } catch (error) {
        return formatActionError(error, 'Failed to mark settlement as paid');
    }
}

export async function deleteDriverSettlement(id: string): Promise<ActionResult<void>> {
    try {
        const authCheck = await requireAdmin();
        if (!authCheck.authorized) {
            return { success: false, error: authCheck.error };
        }

        const deleted = await prisma.driverSettlement.deleteMany({
            where: { id, companyId: authCheck.companyId, status: 'PENDING' },
        });

        if (deleted.count === 0) {
            return { success: false, error: 'Pending settlement not found (paid records cannot be deleted)' };
        }

        await recordAuditLog({
            companyId: authCheck.companyId,
            actorId: authCheck.userId,
            actorRole: authCheck.role,
            action: 'DRIVER_SETTLEMENT_DELETED',
            resourceType: 'DriverSettlement',
            resourceId: id,
        });

        revalidatePath('/settlements');
        return { success: true };
    } catch (error) {
        return formatActionError(error, 'Failed to delete settlement');
    }
}
