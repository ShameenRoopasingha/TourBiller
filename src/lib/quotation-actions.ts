'use server';

import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { QuotationSchema, type ActionResult, type QuotationWithSchedule } from '@/lib/validations';
import { revalidateFor } from '@/lib/revalidation';
import { requireAdmin, requireAuth } from '@/lib/auth-guard';
import { checkVehicleAvailability } from '@/lib/vehicle-actions';
import { checkDriverAvailability } from '@/lib/user-actions';
import { assertVehicleAndDriverAvailableTx } from '@/lib/availability-tx';
import { formatActionError } from '@/lib/error-handler';
import { formatAppDate } from '@/lib/date-utils';
import { recordAuditLog } from '@/lib/audit';

// Types for server responses


/**
 * Generate a quotation from tour schedule and customer data
 * Auto-calculates totals from the schedule's day items.
 */
export async function generateQuotation(
    tourScheduleId: string | null | undefined,
    formData: FormData
): Promise<ActionResult<string>> {
    try {
        const authCheck = await requireAdmin();
        if (!authCheck.authorized) {
            return { success: false, error: authCheck.error };
        }

        const rawData = {
            tourScheduleId,
            customerName: formData.get('customerName') as string,
            customerEmail: formData.get('customerEmail') as string || undefined,
            customerPhone: formData.get('customerPhone') as string || undefined,
            vehicleNo: formData.get('vehicleNo') as string || undefined,
            numberOfPersons: parseInt(formData.get('numberOfPersons') as string) || 1,
            startDate: formData.get('startDate') ? new Date(formData.get('startDate') as string) : undefined,
            endDate: formData.get('endDate') ? new Date(formData.get('endDate') as string) : undefined,
            pickupLocation: formData.get('pickupLocation') as string || undefined,
            dropLocation: formData.get('dropLocation') as string || undefined,
            hireRatePerDay: parseFloat(formData.get('hireRatePerDay') as string) || 0,
            kmPerDay: parseFloat(formData.get('kmPerDay') as string) || 0,
            excessKmRate: parseFloat(formData.get('excessKmRate') as string) || 0,
            extraHourRate: parseFloat(formData.get('extraHourRate') as string) || 0,
            markup: parseFloat(formData.get('markup') as string) || 0,
            discount: parseFloat(formData.get('discount') as string) || 0,
            driverCostPerDay: parseFloat(formData.get('driverCostPerDay') as string) || 0,
            advanceAmount: parseFloat(formData.get('advanceAmount') as string) || 0,
            excludedItems: formData.get('excludedItems') as string || undefined,
            notes: formData.get('notes') as string || undefined,
            status: formData.get('status') as string || 'DRAFT',
            validUntil: formData.get('validUntil') ? new Date(formData.get('validUntil') as string) : undefined,
            driverId: (formData.get('driverId') as string) || undefined,
        };

        const validated = QuotationSchema.parse(rawData);

        // Fetch the tour schedule with items to calculate totals if provided
        let schedule = null;
        if (validated.tourScheduleId) {
            schedule = await prisma.tourSchedule.findFirst({
                where: { id: validated.tourScheduleId, companyId: authCheck.companyId },
                include: { items: true },
            });
            if (!schedule) {
                return { success: false, error: 'Tour schedule not found for this company.' };
            }
        }

        if (validated.driverId) {
            const ownedDriver = await prisma.user.findFirst({
                where: { id: validated.driverId, companyId: authCheck.companyId },
                select: { id: true },
            });
            if (!ownedDriver) {
                return { success: false, error: 'Driver not found for this company.' };
            }
        }

        // Check vehicle availability if both vehicle and dates are provided
        if (validated.vehicleNo && validated.startDate && validated.endDate) {
            const availability = await checkVehicleAvailability(
                validated.vehicleNo,
                validated.startDate,
                validated.endDate!,
                undefined,
                'Quotation'
            );
            if (availability.success && availability.data && !availability.data.available) {
                const conflict = availability.data.conflicts[0];
                throw new Error(`Vehicle ${validated.vehicleNo} is already occupied by ${conflict.customer} (${conflict.type}: ${conflict.reference}) from ${formatAppDate(conflict.start)} to ${formatAppDate(conflict.end)}`);
            }
        }

        // Check driver availability if driver and dates are provided
        if (validated.driverId && validated.startDate && validated.endDate) {
            const driverAvailability = await checkDriverAvailability(
                validated.driverId,
                validated.startDate,
                validated.endDate,
                undefined,
                'Quotation'
            );
            if (driverAvailability.success && driverAvailability.data && !driverAvailability.data.available) {
                const conflict = driverAvailability.data.conflicts[0];
                throw new Error(`Driver is already assigned to a tour for ${conflict.customer} (${conflict.type}) from ${formatAppDate(conflict.start)} to ${formatAppDate(conflict.end)}`);
            }
        }

        // Calculate totals from day items in a single pass (if schedule provided)
        const itemTotals = schedule?.items?.reduce(
            (acc, item) => ({
                distance: acc.distance + item.distanceKm,
                accommodation: acc.accommodation + item.accommodation,
                meals: acc.meals + item.meals,
                activities: acc.activities + item.activities,
                other: acc.other + item.otherCosts,
            }),
            { distance: 0, accommodation: 0, meals: 0, activities: 0, other: 0 }
        ) || { distance: 0, accommodation: 0, meals: 0, activities: 0, other: 0 };

        const days = schedule?.days || (
            (validated.startDate && validated.endDate)
                ? Math.max(1, Math.round((new Date(validated.endDate).getTime() - new Date(validated.startDate).getTime()) / (1000 * 60 * 60 * 24)) + 1)
                : 1
        );
        const ratePerDay = validated.hireRatePerDay || 0;
        const kmPerDay = validated.kmPerDay || 0;
        const excessKmRate = validated.excessKmRate || 0;
        const finalDistance = (validated.totalDistance && validated.totalDistance > 0)
            ? validated.totalDistance
            : itemTotals.distance;

        const isPerKmMode = ratePerDay === 0;
        const includedKm = isPerKmMode ? 0 : (days * kmPerDay);
        const excessKm = (!isPerKmMode && kmPerDay > 0)
            ? Math.max(0, finalDistance - includedKm)
            : 0;
        const excessKmCost = excessKm * excessKmRate;

        const baseTransportCost = isPerKmMode ? (finalDistance * excessKmRate) : (days * ratePerDay);
        const transportCost = baseTransportCost + excessKmCost;

        const driverTotal = days * (validated.driverCostPerDay || 0);
        const subtotal = transportCost + driverTotal + itemTotals.accommodation + itemTotals.meals + itemTotals.activities + itemTotals.other;
        const markupAmount = subtotal * ((validated.markup || 0) / 100);
        const totalAmount = subtotal + markupAmount - (validated.discount || 0);

        let vehicleId: string | null = null;
        if (validated.vehicleNo) {
            const fleetVehicle = await prisma.vehicle.findUnique({
                where: {
                    companyId_vehicleNo: {
                        companyId: authCheck.companyId,
                        vehicleNo: validated.vehicleNo,
                    }
                },
                select: { id: true },
            });
            if (fleetVehicle) vehicleId = fleetVehicle.id;
        }

        const quotation = await prisma.$transaction(
            async (tx) => {
                if (validated.startDate && validated.endDate && (validated.vehicleNo || validated.driverId)) {
                    await assertVehicleAndDriverAvailableTx(tx, {
                        companyId: authCheck.companyId,
                        vehicleNo: validated.vehicleNo,
                        driverId: validated.driverId,
                        startDate: validated.startDate,
                        endDate: validated.endDate,
                    });
                }
                return tx.quotation.create({
                    data: {
                        companyId: authCheck.companyId,
                        vehicleId,
                        tourScheduleId: validated.tourScheduleId || null,
                        customerName: validated.customerName,
                        customerEmail: validated.customerEmail || null,
                        customerPhone: validated.customerPhone || null,
                        vehicleNo: validated.vehicleNo || null,
                        numberOfPersons: validated.numberOfPersons || 1,
                        startDate: validated.startDate || null,
                        endDate: validated.endDate || null,
                        pickupLocation: validated.pickupLocation || null,
                        dropLocation: validated.dropLocation || null,
                        hireRatePerDay: validated.hireRatePerDay || 0,
                        kmPerDay: validated.kmPerDay || 0,
                        excessKmRate: validated.excessKmRate || 0,
                        extraHourRate: validated.extraHourRate || 0,
                        totalDistance: finalDistance,
                        transportCost,
                        accommodationTotal: itemTotals.accommodation,
                        mealsTotal: itemTotals.meals,
                        activitiesTotal: itemTotals.activities,
                        otherCostsTotal: itemTotals.other,
                        markup: validated.markup || 0,
                        discount: validated.discount || 0,
                        driverCostPerDay: validated.driverCostPerDay || 0,
                        advanceAmount: validated.advanceAmount || 0,
                        excludedItems: validated.excludedItems || null,
                        totalAmount: Math.max(0, totalAmount),
                        notes: validated.notes || null,
                        validUntil: validated.validUntil || null,
                        status: 'DRAFT',
                        driverId: validated.driverId || null,
                        // eslint-disable-next-line @typescript-eslint/no-explicit-any
                    } as any,
                });
            },
            { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }
        );

        revalidateFor('quotation');
        return { success: true, data: quotation.id };
    } catch (error) {
        return formatActionError(error, 'Failed to generate quotation');
    }
}

/**
 * Get all quotations with optional search
 */
export async function getQuotations(
    searchQuery?: string
): Promise<ActionResult<QuotationWithSchedule[]>> {
    try {
        const authCheck = await requireAdmin();
        if (!authCheck.authorized) {
            return { success: false, error: authCheck.error };
        }

        const quotations = await prisma.quotation.findMany({
            where: {
                companyId: authCheck.companyId,
                AND: searchQuery ? {
                    OR: [
                        { customerName: { contains: searchQuery, mode: 'insensitive' } },
                        { tourSchedule: { name: { contains: searchQuery, mode: 'insensitive' } } },
                        ...(Number.isFinite(Number(searchQuery))
                            ? [{ quotationNumber: { equals: Number(searchQuery) } }]
                            : []),
                    ],
                } : undefined,
            },
            include: {
                tourSchedule: {
                    include: { items: { orderBy: { dayNumber: 'asc' } } },
                },
                driver: {
                    select: {
                        id: true,
                        name: true,
                        email: true,
                    },
                },
            },
            orderBy: { createdAt: 'desc' },
        });

        return { success: true, data: quotations as unknown as QuotationWithSchedule[] };
    } catch (error) {
        return formatActionError(error, 'Failed to fetch quotations');
    }
}

/**
 * Get a single quotation by ID with full tour schedule details
 */
export async function getQuotationById(
    id: string
): Promise<ActionResult<QuotationWithSchedule>> {
    try {
        const authCheck = await requireAdmin();
        if (!authCheck.authorized) {
            return { success: false, error: authCheck.error };
        }

        const quotation = await prisma.quotation.findFirst({
            where: { id, companyId: authCheck.companyId },
            include: {
                tourSchedule: {
                    include: { items: { orderBy: { dayNumber: 'asc' } } },
                },
                driver: {
                    select: {
                        id: true,
                        name: true,
                        email: true,
                    },
                },
            },
        });

        if (!quotation) {
            return { success: false, error: 'Quotation not found' };
        }

        return { success: true, data: quotation as unknown as QuotationWithSchedule };
    } catch (error) {
        return formatActionError(error, 'Failed to fetch quotation');
    }
}

/**
 * Update an existing quotation
 */
export async function updateQuotation(
    id: string,
    tourScheduleId: string | null | undefined,
    formData: FormData
): Promise<ActionResult<string>> {
    try {
        const authCheck = await requireAdmin();
        if (!authCheck.authorized) {
            return { success: false, error: authCheck.error };
        }

        const rawData = {
            id,
            tourScheduleId,
            customerName: formData.get('customerName') as string,
            customerEmail: formData.get('customerEmail') as string || undefined,
            customerPhone: formData.get('customerPhone') as string || undefined,
            vehicleNo: formData.get('vehicleNo') as string || undefined,
            numberOfPersons: parseInt(formData.get('numberOfPersons') as string) || 1,
            startDate: formData.get('startDate') ? new Date(formData.get('startDate') as string) : undefined,
            endDate: formData.get('endDate') ? new Date(formData.get('endDate') as string) : undefined,
            pickupLocation: formData.get('pickupLocation') as string || undefined,
            dropLocation: formData.get('dropLocation') as string || undefined,
            hireRatePerDay: parseFloat(formData.get('hireRatePerDay') as string) || 0,
            kmPerDay: parseFloat(formData.get('kmPerDay') as string) || 0,
            excessKmRate: parseFloat(formData.get('excessKmRate') as string) || 0,
            extraHourRate: parseFloat(formData.get('extraHourRate') as string) || 0,
            markup: parseFloat(formData.get('markup') as string) || 0,
            discount: parseFloat(formData.get('discount') as string) || 0,
            driverCostPerDay: parseFloat(formData.get('driverCostPerDay') as string) || 0,
            advanceAmount: parseFloat(formData.get('advanceAmount') as string) || 0,
            excludedItems: formData.get('excludedItems') as string || undefined,
            notes: formData.get('notes') as string || undefined,
            status: formData.get('status') as string || 'DRAFT',
            validUntil: formData.get('validUntil') ? new Date(formData.get('validUntil') as string) : undefined,
            driverId: (formData.get('driverId') as string) || undefined,
        };

        const validated = QuotationSchema.parse(rawData);

        // Check vehicle availability (excluding this quotation)
        if (validated.vehicleNo && validated.startDate && validated.endDate) {
            const availability = await checkVehicleAvailability(
                validated.vehicleNo,
                validated.startDate,
                validated.endDate,
                id,
                'Quotation'
            );
            if (availability.success && availability.data && !availability.data.available) {
                const conflict = availability.data.conflicts[0];
                return { 
                    success: false, 
                    error: `Vehicle ${validated.vehicleNo} is already occupied by ${conflict.customer} (${conflict.type}: ${conflict.reference}) until ${formatAppDate(conflict.end)}` 
                };
            }
        }

        // Check driver availability if driver and dates are provided
        if (validated.driverId && validated.startDate && validated.endDate) {
            const driverAvailability = await checkDriverAvailability(
                validated.driverId,
                validated.startDate,
                validated.endDate,
                id,
                'Quotation'
            );
            if (driverAvailability.success && driverAvailability.data && !driverAvailability.data.available) {
                const conflict = driverAvailability.data.conflicts[0];
                return { 
                    success: false, 
                    error: `Driver is already assigned to a tour for ${conflict.customer} (${conflict.type}) from ${formatAppDate(conflict.start)} to ${formatAppDate(conflict.end)}` 
                };
            }
        }

        // Get schedule details for calculations (if provided)
        let schedule = null;
        if (tourScheduleId) {
            schedule = await prisma.tourSchedule.findFirst({
                where: { id: tourScheduleId, companyId: authCheck.companyId },
                include: { items: true },
            });
            if (!schedule) {
                return { success: false, error: 'Tour schedule not found for this company.' };
            }
        }

        if (validated.driverId) {
            const ownedDriver = await prisma.user.findFirst({
                where: { id: validated.driverId, companyId: authCheck.companyId },
                select: { id: true },
            });
            if (!ownedDriver) {
                return { success: false, error: 'Driver not found for this company.' };
            }
        }

        // Calculate totals
        const itemTotals = schedule?.items?.reduce(
            (acc, item) => ({
                distance: acc.distance + item.distanceKm,
                accommodation: acc.accommodation + item.accommodation,
                meals: acc.meals + item.meals,
                activities: acc.activities + item.activities,
                other: acc.other + item.otherCosts,
            }),
            { distance: 0, accommodation: 0, meals: 0, activities: 0, other: 0 }
        ) || { distance: 0, accommodation: 0, meals: 0, activities: 0, other: 0 };

        const days = schedule?.days || (
            (validated.startDate && validated.endDate)
                ? Math.max(1, Math.round((new Date(validated.endDate).getTime() - new Date(validated.startDate).getTime()) / (1000 * 60 * 60 * 24)) + 1)
                : 1
        );
        const ratePerDay = validated.hireRatePerDay || 0;
        const kmPerDay = validated.kmPerDay || 0;
        const excessKmRate = validated.excessKmRate || 0;
        const finalDistance = (validated.totalDistance && validated.totalDistance > 0)
            ? validated.totalDistance
            : itemTotals.distance;

        const isPerKmMode = ratePerDay === 0;
        const includedKm = isPerKmMode ? 0 : (days * kmPerDay);
        const excessKm = (!isPerKmMode && kmPerDay > 0)
            ? Math.max(0, finalDistance - includedKm)
            : 0;
        const excessKmCost = excessKm * excessKmRate;

        const baseTransportCost = isPerKmMode ? (finalDistance * excessKmRate) : (days * ratePerDay);
        const transportCost = baseTransportCost + excessKmCost;

        const driverTotal = days * (validated.driverCostPerDay || 0);
        const subtotal = transportCost + driverTotal + itemTotals.accommodation + itemTotals.meals + itemTotals.activities + itemTotals.other;
        const markupAmount = subtotal * ((validated.markup || 0) / 100);
        const totalAmount = subtotal + markupAmount - (validated.discount || 0);

        let vehicleId: string | null = null;
        if (validated.vehicleNo) {
            const fleetVehicle = await prisma.vehicle.findUnique({
                where: {
                    companyId_vehicleNo: {
                        companyId: authCheck.companyId,
                        vehicleNo: validated.vehicleNo,
                    }
                },
                select: { id: true },
            });
            if (fleetVehicle) vehicleId = fleetVehicle.id;
        }

        const _res = await prisma.$transaction(
            async (tx) => {
                if (validated.startDate && validated.endDate && (validated.vehicleNo || validated.driverId)) {
                    await assertVehicleAndDriverAvailableTx(tx, {
                        companyId: authCheck.companyId,
                        vehicleNo: validated.vehicleNo,
                        driverId: validated.driverId,
                        startDate: validated.startDate,
                        endDate: validated.endDate,
                        excludeQuotationId: id,
                    });
                }
                return tx.quotation.updateMany({
                    where: { id, companyId: authCheck.companyId },
                    data: {
                        ...validated,
                        vehicleId,
                        tourScheduleId,
                        driverId: validated.driverId || null,
                        totalDistance: finalDistance,
                        transportCost,
                        accommodationTotal: itemTotals.accommodation,
                        mealsTotal: itemTotals.meals,
                        activitiesTotal: itemTotals.activities,
                        otherCostsTotal: itemTotals.other,
                        totalAmount,
                    },
                });
            },
            { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }
        );
        if (_res.count === 0) return { success: false, error: 'Record not found or unauthorized' };

        revalidateFor('quotation');
        return { success: true, data: id };
    } catch (error) {
        return formatActionError(error, 'Failed to update quotation');
    }
}

/**
 * Update quotation status
 */
export async function updateQuotationStatus(
    id: string,
    status: string
): Promise<ActionResult<void>> {
    try {
        const authCheck = await requireAdmin();
        if (!authCheck.authorized) {
            return { success: false, error: authCheck.error };
        }

        const validStatuses = ['DRAFT', 'SENT', 'ACCEPTED', 'CONVERTED', 'EXPIRED'];
        if (!validStatuses.includes(status)) {
            return { success: false, error: `Invalid status. Must be one of: ${validStatuses.join(', ')}` };
        }

        if (status === 'ACCEPTED') {
            const quotation = await prisma.quotation.findFirst({
                where: { id, companyId: authCheck.companyId },
                select: { vehicleNo: true, startDate: true, endDate: true, driverId: true }
            });

            if (quotation?.vehicleNo && quotation?.startDate && quotation?.endDate) {
                const availability = await checkVehicleAvailability(
                    quotation.vehicleNo,
                    quotation.startDate,
                    quotation.endDate,
                    id, // Exclude current quotation
                    'Quotation'
                );
                if (availability.success && availability.data && !availability.data.available) {
                    const conflict = availability.data.conflicts[0];
                    return { 
                        success: false, 
                        error: `Cannot accept quotation. Vehicle ${quotation.vehicleNo} is already occupied by ${conflict.customer} (${conflict.type}: ${conflict.reference}) until ${formatAppDate(conflict.end)}` 
                    };
                }
            }

            if (quotation?.driverId && quotation?.startDate && quotation?.endDate) {
                const driverAvailability = await checkDriverAvailability(
                    quotation.driverId,
                    quotation.startDate,
                    quotation.endDate,
                    id, // Exclude current quotation
                    'Quotation'
                );
                if (driverAvailability.success && driverAvailability.data && !driverAvailability.data.available) {
                    const conflict = driverAvailability.data.conflicts[0];
                    return { 
                        success: false, 
                        error: `Cannot accept quotation. Driver is already assigned to a tour for ${conflict.customer} (${conflict.type}) until ${formatAppDate(conflict.end)}` 
                    };
                }
            }
        }

        const _res = await prisma.$transaction(
            async (tx) => {
                if (status === 'ACCEPTED') {
                    const currentQ = await tx.quotation.findFirst({
                        where: { id, companyId: authCheck.companyId },
                        select: { vehicleNo: true, startDate: true, endDate: true, driverId: true },
                    });
                    if (currentQ?.startDate && currentQ?.endDate && (currentQ.vehicleNo || currentQ.driverId)) {
                        await assertVehicleAndDriverAvailableTx(tx, {
                            companyId: authCheck.companyId,
                            vehicleNo: currentQ.vehicleNo,
                            driverId: currentQ.driverId,
                            startDate: currentQ.startDate,
                            endDate: currentQ.endDate,
                            excludeQuotationId: id,
                        });
                    }
                }
                return tx.quotation.updateMany({
                    where: { id, companyId: authCheck.companyId },
                    data: { status },
                });
            },
            { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }
        );
        if (_res.count === 0) return { success: false, error: 'Record not found or unauthorized' };

        revalidateFor('quotation');
        return { success: true };
    } catch (error) {
        return formatActionError(error, 'Failed to update quotation status');
    }
}

/**
 * Delete a quotation
 */
export async function deleteQuotation(id: string): Promise<ActionResult<void>> {
    try {
        const authCheck = await requireAdmin();
        if (!authCheck.authorized) {
            return { success: false, error: authCheck.error };
        }

        const _res = await prisma.quotation.deleteMany({
            where: { id, companyId: authCheck.companyId },
        });
        if (_res.count === 0) return { success: false, error: 'Record not found or unauthorized' };

        await recordAuditLog({
            companyId: authCheck.companyId,
            actorId: authCheck.userId,
            actorRole: authCheck.role,
            action: 'QUOTATION_DELETED',
            resourceType: 'Quotation',
            resourceId: id,
            metadata: { deletedCount: _res.count },
        });

        revalidateFor('quotation');
        return { success: true };
    } catch (error) {
        return formatActionError(error, 'Failed to delete quotation');
    }
}

/**
 * Convert a quotation into a booking
 */
export async function convertQuotationToBooking(
    quotationId: string,
    assignedDriverId?: string | null
): Promise<ActionResult<string>> {
    try {
        const authCheck = await requireAdmin();
        if (!authCheck.authorized) {
            return { success: false, error: authCheck.error };
        }

        const quotation = await prisma.quotation.findFirst({
            where: { id: quotationId, companyId: authCheck.companyId },
        });

        if (!quotation) {
            throw new Error('Quotation not found');
        }
        const conversionMarker = `Autogenerated from Quotation #${quotation.quotationNumber}.`;
        const existingBooking = await prisma.booking.findFirst({
            where: {
                companyId: authCheck.companyId,
                notes: { contains: conversionMarker },
            },
            select: { id: true },
        });

        if (existingBooking) {
            if (quotation.status !== 'CONVERTED') {
                await prisma.quotation.updateMany({
                    where: { id: quotationId, companyId: authCheck.companyId },
                    data: { status: 'CONVERTED' },
                });
            }
            return { success: true, data: existingBooking.id };
        }

        if (quotation.status === 'CONVERTED') {
            throw new Error('This quotation has already been converted to a booking.');
        }
        if (quotation.status !== 'ACCEPTED') {
            throw new Error('Quotation must be accepted before it can be converted to a booking');
        }
        if (!quotation.startDate) {
            throw new Error('Quotation must have a start date to become a booking');
        }
        if (!quotation.vehicleNo) {
            throw new Error('Quotation must have a vehicle assigned to become a booking');
        }

        const effectiveDriverId = assignedDriverId !== undefined
            ? (assignedDriverId || null)
            : (quotation.driverId || null);

        if (effectiveDriverId) {
            const ownedDriver = await prisma.user.findFirst({
                where: { id: effectiveDriverId, companyId: authCheck.companyId },
                select: { id: true },
            });
            if (!ownedDriver) {
                throw new Error('Assigned driver does not belong to this company');
            }
        }

        let tourScheduleName = '';
        if (quotation.tourScheduleId) {
            const tourSchedule = await prisma.tourSchedule.findFirst({
                where: { id: quotation.tourScheduleId, companyId: authCheck.companyId },
                select: { name: true },
            });
            if (tourSchedule) {
                tourScheduleName = tourSchedule.name;
            }
        }

        // Keep the availability queries outside the interactive transaction so they cannot consume its timeout.
        if (quotation.endDate) {
            const availability = await checkVehicleAvailability(
                quotation.vehicleNo,
                quotation.startDate,
                quotation.endDate,
                quotationId,
                'Quotation'
            );
            if (!availability.success) {
                throw new Error(availability.error || 'Failed to check vehicle availability');
            }
            if (availability.data && !availability.data.available) {
                const conflict = availability.data.conflicts[0];
                throw new Error(`Cannot convert to booking. Vehicle ${quotation.vehicleNo} is already occupied by ${conflict.customer} (${conflict.type}: ${conflict.reference}) until ${formatAppDate(conflict.end)}`);
            }

            if (effectiveDriverId) {
                const driverAvailability = await checkDriverAvailability(
                    effectiveDriverId,
                    quotation.startDate,
                    quotation.endDate,
                    quotationId,
                    'Quotation'
                );
                if (!driverAvailability.success) {
                    throw new Error(driverAvailability.error || 'Failed to check driver availability');
                }
                if (driverAvailability.data && !driverAvailability.data.available) {
                    const conflict = driverAvailability.data.conflicts[0];
                    throw new Error(`Cannot convert to booking. Driver is already assigned to a tour for ${conflict.customer} (${conflict.type}) until ${formatAppDate(conflict.end)}`);
                }
            }
        }

        const newBookingId = await prisma.$transaction(
            async (tx) => {
                const currentQuotation = await tx.quotation.findFirst({
                    where: { id: quotationId, companyId: authCheck.companyId },
                });
                if (!currentQuotation) {
                    throw new Error('Quotation not found');
                }

                const existingBooking = await tx.booking.findFirst({
                    where: {
                        companyId: authCheck.companyId,
                        notes: { contains: conversionMarker },
                    },
                    select: { id: true },
                });
                if (existingBooking) {
                    await tx.quotation.updateMany({
                        where: { id: quotationId, companyId: authCheck.companyId },
                        data: { status: 'CONVERTED' },
                    });
                    throw new Error('This quotation has already been converted to a booking.');
                }

                if (
                    currentQuotation.status !== 'ACCEPTED' ||
                    currentQuotation.vehicleNo !== quotation.vehicleNo ||
                    currentQuotation.startDate?.getTime() !== quotation.startDate?.getTime() ||
                    currentQuotation.endDate?.getTime() !== quotation.endDate?.getTime()
                ) {
                    throw new Error('Quotation changed while converting. Refresh and try again.');
                }

                let destination = 'Various locations (Tour)';
                const q = currentQuotation as Record<string, unknown>;
                if (q.pickupLocation || q.dropLocation) {
                    destination = `${(q.pickupLocation as string) || 'Not specified'} to ${(q.dropLocation as string) || 'Not specified'}`;
                }

                const finalDriverId = assignedDriverId !== undefined
                    ? (assignedDriverId || null)
                    : (currentQuotation.driverId || null);

                await assertVehicleAndDriverAvailableTx(tx, {
                    companyId: currentQuotation.companyId,
                    vehicleNo: currentQuotation.vehicleNo,
                    driverId: finalDriverId,
                    startDate: currentQuotation.startDate!,
                    endDate: (q.endDate as Date | null) || currentQuotation.startDate!,
                    excludeQuotationId: quotationId,
                });

                const booking = await tx.booking.create({
                    data: {
                        companyId: currentQuotation.companyId,
                        vehicleNo: currentQuotation.vehicleNo!,
                        customerName: currentQuotation.customerName,
                        startDate: currentQuotation.startDate!,
                        endDate: q.endDate as Date | null,
                        destination,
                        pickupLocation: currentQuotation.pickupLocation || null,
                        dropLocation: currentQuotation.dropLocation || null,
                        notes: `${tourScheduleName ? `Tour schedule: ${tourScheduleName}\n` : ''}${conversionMarker} ${currentQuotation.notes || ''}`.trim(),
                        advanceAmount: currentQuotation.advanceAmount,
                        driverId: finalDriverId,
                        status: 'CONFIRMED',
                    },
                });

                await tx.quotation.updateMany({
                    where: { id: quotationId, companyId: authCheck.companyId },
                    data: {
                        status: 'CONVERTED',
                        driverId: finalDriverId,
                    },
                });

                if (finalDriverId) {
                    await tx.tripActivity.create({
                        data: {
                            companyId: currentQuotation.companyId,
                            bookingId: booking.id,
                            driverId: finalDriverId,
                            type: 'NOTE',
                            note: `Tour assigned to driver from Quotation #${currentQuotation.quotationNumber}.`,
                        },
                    });
                }

                return booking.id;
            },
            { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }
        );

        revalidateFor('booking');
        revalidateFor('quotation');

        return { success: true, data: newBookingId };
    } catch (error) {
        return formatActionError(error, 'Failed to convert quotation to booking');
    }
}

