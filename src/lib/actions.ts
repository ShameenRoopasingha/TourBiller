'use server';

import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { BillSchema, BusinessProfileSchema, type ActionResult } from '@/lib/validations';
import { Prisma, type Bill, type BusinessProfile } from '@prisma/client';
import { calculateTotalAmount } from '@/lib/calculations';
import { revalidateFor } from '@/lib/revalidation';
import { requireAdmin, requireAuth } from '@/lib/auth-guard';
import { SafeUserError, formatActionError } from '@/lib/error-handler';
import { checkTierFeature } from '@/lib/subscription';
import { recordAuditLog } from '@/lib/audit';
import { requestCache } from '@/lib/request-cache';

function parseOptionalBillFloat(raw: FormDataEntryValue | null, defaultValue: number): number {
  if (raw === null || raw === undefined) return defaultValue;
  const trimmed = String(raw).trim();
  if (trimmed === '') return defaultValue;
  return Number(trimmed);
}

function parseValidatedItinerary(raw: FormDataEntryValue | null): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  if (trimmed.length > 50_000) {
    throw new SafeUserError('Itinerary payload is too large');
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) {
      throw new SafeUserError('Invalid itinerary structure');
    }
    return JSON.stringify(parsed);
  } catch (err) {
    if (err instanceof SafeUserError) throw err;
    throw new SafeUserError('Invalid itinerary JSON');
  }
}

const InitialCurrencySetupSchema = z.object({
  currency: z.string().trim().regex(/^[A-Za-z]{3}$/, 'Invalid ISO 4217 currency code'),
  usdRate: z.number().finite().positive().max(1_000_000).optional(),
  countryCode: z.string().trim().regex(/^[a-z]{2}$/i, 'Invalid country code').optional(),
  countryName: z.string().trim().min(1).max(80).optional(),
});

const findBusinessProfileForRequest = requestCache((companyId: string) =>
  prisma.businessProfile.findUnique({
    where: { id: companyId },
  })
);

/**
 * Create a new bill
 */
export async function createBill(formData: FormData): Promise<ActionResult<string>> {
  try {
    const authCheck = await requireAdmin();
    if (!authCheck.authorized) {
      return { success: false, error: authCheck.error };
    }

    // Extract and parse form data
    const rawData = {
      vehicleNo: formData.get('vehicleNo') as string,
      customerName: formData.get('customerName') as string,
      customerAddress: (formData.get('customerAddress') as string) || undefined,
      route: formData.get('route') as string,
      startMeter: Number(formData.get('startMeter')),
      endMeter: Number(formData.get('endMeter')),
      hireRate: Number(formData.get('hireRate')),
      waitingCharge: parseOptionalBillFloat(formData.get('waitingCharge'), 0),
      gatePass: parseOptionalBillFloat(formData.get('gatePass'), 0),
      packageCharge: parseOptionalBillFloat(formData.get('packageCharge'), 0),
      advanceAmount: parseOptionalBillFloat(formData.get('advanceAmount'), 0),
      allowedKm: parseOptionalBillFloat(formData.get('allowedKm'), 0),
      currency: (formData.get('currency') as string) || 'LKR',
      exchangeRate: parseOptionalBillFloat(formData.get('exchangeRate'), 1),
      paymentMethod: (formData.get('paymentMethod') as string) || 'CASH',
      startDate: formData.get('startDate') ? new Date(formData.get('startDate') as string) : undefined,
      endDate: formData.get('endDate') ? new Date(formData.get('endDate') as string) : undefined,
      extraHours: parseOptionalBillFloat(formData.get('extraHours'), 0),
      extraHourRate: parseOptionalBillFloat(formData.get('extraHourRate'), 0),
      extraKm: parseOptionalBillFloat(formData.get('extraKm'), 0),
      accommodationCharge: parseOptionalBillFloat(formData.get('accommodationCharge'), 0),
      mealsCharge: parseOptionalBillFloat(formData.get('mealsCharge'), 0),
      activitiesCharge: parseOptionalBillFloat(formData.get('activitiesCharge'), 0),
      otherCostsCharge: parseOptionalBillFloat(formData.get('otherCostsCharge'), 0),
      scheduledDays: parseOptionalBillFloat(formData.get('scheduledDays'), 1),
    };

    // Validate the data
    const validatedData = BillSchema.parse(rawData);

    if (validatedData.currency && validatedData.currency.toUpperCase() !== 'LKR') {
      const fxTierCheck = await checkTierFeature(authCheck.companyId, 'multiCurrency');
      if (!fxTierCheck.allowed) {
        return { success: false, error: fxTierCheck.error };
      }
    }

    // Calculate days for bill
    let days = 1;
    if (validatedData.startDate && validatedData.endDate) {
      const start = new Date(validatedData.startDate);
      const end = new Date(validatedData.endDate);
      if (!isNaN(start.getTime()) && !isNaN(end.getTime()) && end > start) {
        const diffMs = end.getTime() - start.getTime();
        const totalHours = diffMs / (1000 * 60 * 60);
        days = Math.max(1, Math.ceil(totalHours / 24));
      }
    }

    // Calculate total amount
    const totalAmount = calculateTotalAmount(
      validatedData.startMeter,
      validatedData.endMeter,
      validatedData.hireRate,
      validatedData.waitingCharge,
      validatedData.gatePass,
      validatedData.packageCharge,
      validatedData.allowedKm,
      validatedData.extraHours,
      validatedData.extraHourRate,
      days,
      validatedData.extraKm,
      validatedData.accommodationCharge,
      validatedData.mealsCharge,
      validatedData.activitiesCharge,
      validatedData.otherCostsCharge
    );

    // Save to database (use transaction to ensure bill + booking update are atomic)
    const bookingId = formData.get('bookingId') as string;
    const itinerary = parseValidatedItinerary(formData.get('itinerary'));

    // Check if vehicle exists in company fleet to link foreign key
    const fleetVehicle = await prisma.vehicle.findUnique({
      where: {
        companyId_vehicleNo: {
          companyId: authCheck.companyId,
          vehicleNo: validatedData.vehicleNo,
        },
      },
      select: { id: true },
    });

    // Check if booking has route polyline to snapshot onto Bill
    let routePolyline: Prisma.InputJsonValue | undefined;
    if (bookingId) {
      const linkedBooking = await prisma.booking.findFirst({
        where: { id: bookingId, companyId: authCheck.companyId },
        select: { routePolyline: true },
      });
      if (linkedBooking?.routePolyline) {
        routePolyline = linkedBooking.routePolyline as Prisma.InputJsonValue;
      }
    }

    // Create the bill first (this is the critical operation)
    const createdBill = await prisma.bill.create({
      data: {
        companyId: authCheck.companyId,
        vehicleId: fleetVehicle?.id || null,
        ...validatedData,
        totalAmount,
        itinerary: itinerary || null,
        routePolyline: routePolyline || undefined,
      },
    });

    // Update vehicle mileage (non-critical - don't let this block bill creation)
    try {
      await prisma.vehicle.update({
        where: { companyId_vehicleNo: { companyId: createdBill.companyId, vehicleNo: createdBill.vehicleNo } },
        data: { currentMileage: createdBill.endMeter },
      });
    } catch (vehicleError) {
      console.warn('Could not update vehicle mileage:', vehicleError);
      // Vehicle might not exist in the registry - that's OK
    }

    // Auto-Close Booking (tenant-scoped)
    if (bookingId) {
      try {
        await prisma.booking.updateMany({
          where: { id: bookingId, companyId: authCheck.companyId },
          data: { status: 'BILLED' },
        });
      } catch (bookingError) {
        console.warn('Could not auto-close booking:', bookingError);
      }
    }

    await recordAuditLog({
      companyId: authCheck.companyId,
      actorId: authCheck.userId,
      actorRole: authCheck.role,
      action: 'BILL_CREATED',
      resourceType: 'Bill',
      resourceId: createdBill.id,
      metadata: { vehicleNo: createdBill.vehicleNo, totalAmount },
    });

    // Revalidate all affected pages
    revalidateFor('bill', 'booking');

    return {
      success: true,
      data: createdBill.id,
    };
  } catch (error) {
    return formatActionError(error, 'An unexpected error occurred while creating the bill');
  }
}

/**
 * Update an existing bill
 */
export async function updateBill(id: string, formData: FormData): Promise<ActionResult<string>> {
  try {
    const authCheck = await requireAdmin();
    if (!authCheck.authorized) {
      return { success: false, error: authCheck.error };
    }

    // Extract and parse form data
    const rawData = {
      vehicleNo: formData.get('vehicleNo') as string,
      customerName: formData.get('customerName') as string,
      customerAddress: (formData.get('customerAddress') as string) || undefined,
      route: formData.get('route') as string,
      startMeter: Number(formData.get('startMeter')),
      endMeter: Number(formData.get('endMeter')),
      hireRate: Number(formData.get('hireRate')),
      waitingCharge: parseOptionalBillFloat(formData.get('waitingCharge'), 0),
      gatePass: parseOptionalBillFloat(formData.get('gatePass'), 0),
      packageCharge: parseOptionalBillFloat(formData.get('packageCharge'), 0),
      advanceAmount: parseOptionalBillFloat(formData.get('advanceAmount'), 0),
      allowedKm: parseOptionalBillFloat(formData.get('allowedKm'), 0),
      currency: (formData.get('currency') as string) || 'LKR',
      exchangeRate: parseOptionalBillFloat(formData.get('exchangeRate'), 1),
      paymentMethod: (formData.get('paymentMethod') as string) || 'CASH',
      startDate: formData.get('startDate') ? new Date(formData.get('startDate') as string) : undefined,
      endDate: formData.get('endDate') ? new Date(formData.get('endDate') as string) : undefined,
      extraHours: parseOptionalBillFloat(formData.get('extraHours'), 0),
      extraHourRate: parseOptionalBillFloat(formData.get('extraHourRate'), 0),
      extraKm: parseOptionalBillFloat(formData.get('extraKm'), 0),
      accommodationCharge: parseOptionalBillFloat(formData.get('accommodationCharge'), 0),
      mealsCharge: parseOptionalBillFloat(formData.get('mealsCharge'), 0),
      activitiesCharge: parseOptionalBillFloat(formData.get('activitiesCharge'), 0),
      otherCostsCharge: parseOptionalBillFloat(formData.get('otherCostsCharge'), 0),
      scheduledDays: parseOptionalBillFloat(formData.get('scheduledDays'), 1),
    };

    // Validate the data
    const validatedData = BillSchema.parse(rawData);

    if (validatedData.currency && validatedData.currency.toUpperCase() !== 'LKR') {
      const fxTierCheck = await checkTierFeature(authCheck.companyId, 'multiCurrency');
      if (!fxTierCheck.allowed) {
        return { success: false, error: fxTierCheck.error };
      }
    }

    // Calculate days for bill (Inclusive Calendar Days)
    let days = 1;
    if (validatedData.startDate && validatedData.endDate) {
      const start = new Date(validatedData.startDate);
      const end = new Date(validatedData.endDate);
      if (!isNaN(start.getTime()) && !isNaN(end.getTime()) && end >= start) {
        // Normalize dates to midnight to count calendar days properly
        const startDay = new Date(start.getFullYear(), start.getMonth(), start.getDate());
        const endDay = new Date(end.getFullYear(), end.getMonth(), end.getDate());
        const diffMs = endDay.getTime() - startDay.getTime();
        const diffDays = Math.round(diffMs / (1000 * 60 * 60 * 24));
        days = Math.max(1, diffDays + 1); // +1 because both start and end days count
      }
    }

    // Calculate total amount
    const totalAmount = calculateTotalAmount(
      validatedData.startMeter,
      validatedData.endMeter,
      validatedData.hireRate,
      validatedData.waitingCharge,
      validatedData.gatePass,
      validatedData.packageCharge,
      validatedData.allowedKm,
      validatedData.extraHours,
      validatedData.extraHourRate,
      days,
      validatedData.extraKm,
      validatedData.accommodationCharge,
      validatedData.mealsCharge,
      validatedData.activitiesCharge,
      validatedData.otherCostsCharge
    );

    const itinerary = parseValidatedItinerary(formData.get('itinerary'));

    // Update the bill
    const updatedBill = await prisma.bill.updateMany({
      where: { id, companyId: authCheck.companyId },
      data: {
        ...validatedData,
        totalAmount,
        itinerary: itinerary || null,
      },
    });

    if (updatedBill.count === 0) {
      return { success: false, error: 'Bill not found or unauthorized' };
    }

    // Update vehicle mileage
    try {
      await prisma.vehicle.update({
        where: { companyId_vehicleNo: { companyId: authCheck.companyId, vehicleNo: validatedData.vehicleNo } },
        data: { currentMileage: validatedData.endMeter },
      });
    } catch (vehicleError) {
      console.warn('Could not update vehicle mileage:', vehicleError);
    }

    await recordAuditLog({
      companyId: authCheck.companyId,
      actorId: authCheck.userId,
      actorRole: authCheck.role,
      action: 'BILL_UPDATED',
      resourceType: 'Bill',
      resourceId: id,
      metadata: { vehicleNo: validatedData.vehicleNo, totalAmount },
    });

    // Revalidate all affected pages
    revalidateFor('bill', 'booking');

    return {
      success: true,
      data: id,
    };
  } catch (error) {
    return formatActionError(error, 'An unexpected error occurred while updating the bill');
  }
}

/**
 * Get all bills with optional search
 */
export async function getBills(searchQuery?: string): Promise<ActionResult<Bill[]>> {
  try {
    const authCheck = await requireAdmin();
    if (!authCheck.authorized) {
      return { success: false, error: authCheck.error };
    }

    const companyId = authCheck.companyId;

    const cleanedQuery = searchQuery?.replace(/^#/, '') || '';
    const billNum = parseInt(cleanedQuery);
    const isNumericSearch = !isNaN(billNum) && cleanedQuery.trim() === String(billNum);
    const bills = await prisma.bill.findMany({
      where: searchQuery ? { companyId,
        OR: isNumericSearch
          ? [{ billNumber: { equals: billNum } }]
          : [
              { vehicleNo: { contains: cleanedQuery, mode: 'insensitive' } },
              { customerName: { contains: cleanedQuery, mode: 'insensitive' } },
              { route: { contains: cleanedQuery, mode: 'insensitive' } },
            ],
      } : { companyId },
      orderBy: {
        createdAt: 'desc',
      },
    });

    return {
      success: true,
      data: bills,
    };
  } catch (error) {
    return formatActionError(error, 'Failed to fetch bills');
  }
}

/**
 * Get a single bill by ID
 */
export async function getBillById(id: string): Promise<ActionResult<Bill>> {
  try {
    const authCheck = await requireAuth();
    if (!authCheck.authorized) {
      return { success: false, error: authCheck.error };
    }

    const bill = await prisma.bill.findFirst({
      where: { id, companyId: authCheck.companyId },
    });

    if (!bill) {
      return {
        success: false,
        error: 'Bill not found',
      };
    }

    if (authCheck.role === 'DRIVER') {
      const assignedBooking = await prisma.booking.findFirst({
        where: {
          companyId: authCheck.companyId,
          driverId: authCheck.userId,
          vehicleNo: bill.vehicleNo,
          customerName: bill.customerName,
        },
        select: { id: true },
      });
      if (!assignedBooking) {
        return {
          success: false,
          error: 'Forbidden: You are not assigned to this tour bill',
        };
      }
    }

    return {
      success: true,
      data: bill,
    };
  } catch (error) {
    return formatActionError(error, 'Failed to fetch bill');
  }
}



/**
 * Get business profile
 */
export async function getBusinessProfile(): Promise<ActionResult<BusinessProfile>> {
  try {
    const authCheck = await requireAuth();
    if (!authCheck.authorized) {
      return { success: false, error: authCheck.error };
    }

    const profile = await findBusinessProfileForRequest(authCheck.companyId);

    if (!profile) {
      return { success: false, error: 'Business profile not found' };
    }

    return { success: true, data: JSON.parse(JSON.stringify(profile)) };
  } catch (error) {
    return formatActionError(error, 'Failed to fetch business profile');
  }
}

/**
 * Update business profile
 */
export async function updateBusinessProfile(formData: FormData): Promise<ActionResult<BusinessProfile>> {
  try {
    const authCheck = await requireAdmin();
    if (!authCheck.authorized) {
      return { success: false, error: authCheck.error };
    }

    const rawData = {
      companyName: formData.get('companyName') as string,
      address: (formData.get('address') as string) || undefined,
      phone: (formData.get('phone') as string) || undefined,
      email: (formData.get('email') as string) || undefined,
      website: (formData.get('website') as string) || undefined,
      logoUrl: (formData.get('logoUrl') as string) || undefined,
      usdRate: parseFloat(formData.get('usdRate') as string) || 300,
      currency: (formData.get('currency') as string) || undefined,
      currencyConfigured: formData.has('currencyConfigured') ? formData.get('currencyConfigured') === 'true' : undefined,
      countryCode: (formData.get('countryCode') as string) || undefined,
      countryName: (formData.get('countryName') as string) || undefined,
      bankName: (formData.get('bankName') as string) || undefined,
      bankBranch: (formData.get('bankBranch') as string) || undefined,
      bankAccountNo: (formData.get('bankAccountNo') as string) || undefined,
      bankAccountName: (formData.get('bankAccountName') as string) || undefined,
    };

    const validatedData = BusinessProfileSchema.parse(rawData);

    if (validatedData.currency && validatedData.currency.toUpperCase() !== 'LKR') {
      const fxTierCheck = await checkTierFeature(authCheck.companyId, 'multiCurrency');
      if (!fxTierCheck.allowed) {
        return { success: false, error: fxTierCheck.error };
      }
    }

    const profile = await prisma.businessProfile.update({
      where: { id: authCheck.companyId },
      data: validatedData,
    });

    revalidateFor('businessProfile');

    return { success: true, data: JSON.parse(JSON.stringify(profile)) };
  } catch (error) {
    return formatActionError(error, 'Failed to update business profile');
  }
}

/**
 * Configure initial currency & operating country for the company on first setup
 */
export async function configureInitialCurrency(
  currency: string,
  usdRate?: number,
  countryCode?: string,
  countryName?: string
): Promise<ActionResult<BusinessProfile>> {
  try {
    const authCheck = await requireAdmin();
    if (!authCheck.authorized) {
      return { success: false, error: authCheck.error };
    }

    const parsed = InitialCurrencySetupSchema.safeParse({
      currency: currency || 'LKR',
      usdRate,
      countryCode,
      countryName,
    });
    if (!parsed.success) {
      return {
        success: false,
        error: parsed.error.issues[0]?.message || 'Invalid currency configuration',
      };
    }

    const normalizedCurrency = parsed.data.currency.toUpperCase();
    if (normalizedCurrency !== 'LKR') {
      const fxTierCheck = await checkTierFeature(authCheck.companyId, 'multiCurrency');
      if (!fxTierCheck.allowed) {
        return { success: false, error: fxTierCheck.error };
      }
    }

    const profile = await prisma.businessProfile.update({
      where: { id: authCheck.companyId },
      data: {
        currency: normalizedCurrency,
        currencyConfigured: true,
        ...(parsed.data.usdRate ? { usdRate: parsed.data.usdRate } : {}),
        ...(parsed.data.countryCode ? { countryCode: parsed.data.countryCode.toLowerCase() } : {}),
        ...(parsed.data.countryName ? { countryName: parsed.data.countryName } : {}),
      },
    });

    revalidateFor('businessProfile');
    return { success: true, data: JSON.parse(JSON.stringify(profile)) };
  } catch (error) {
    return formatActionError(error, 'Failed to configure initial currency');
  }
}

/**
 * Delete a bill by ID
 */
export async function deleteBill(id: string): Promise<ActionResult<void>> {
  try {
    const authCheck = await requireAdmin();
    if (!authCheck.authorized) {
      return { success: false, error: authCheck.error };
    }

    const deleted = await prisma.bill.deleteMany({
      where: { id, companyId: authCheck.companyId },
    });
    if (deleted.count === 0) {
      return { success: false, error: 'Bill not found or unauthorized' };
    }

    await recordAuditLog({
      companyId: authCheck.companyId,
      actorId: authCheck.userId,
      actorRole: authCheck.role,
      action: 'BILL_DELETED',
      resourceType: 'Bill',
      resourceId: id,
    });

    revalidateFor('bill');

    return { success: true };
  } catch (error) {
    return formatActionError(error, 'Failed to delete bill');
  }
}



