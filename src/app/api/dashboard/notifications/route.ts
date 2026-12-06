import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requireAdmin } from '@/lib/auth-guard';
import { getCompanySubscriptionStatus } from '@/lib/subscription';
import { enforceApiRateLimit } from '@/lib/api-rate-limit';

export async function GET(req: Request) {
    try {
        const authCheck = await requireAdmin();
        if (!authCheck.authorized) {
            return NextResponse.json(
                { success: false, error: authCheck.error },
                { status: authCheck.error === 'Unauthorized' ? 401 : 403 }
            );
        }

        const rl = await enforceApiRateLimit(req, {
            prefix: 'vigil-dashboard-notifications',
            identifier: `${authCheck.companyId}:${authCheck.userId}`,
            maxAttempts: 60,
            windowMs: 60 * 1000,
        });
        if (rl.limited) return rl.response;

        const now = new Date();
        const companyId = authCheck.companyId;
        const subStatus = await getCompanySubscriptionStatus(companyId);
        const allowMaintenanceAlerts =
            !subStatus.enforcementActive ||
            (subStatus.active && subStatus.entitlements.features.maintenanceAlerts);
        const todayStart = new Date(now);
        todayStart.setHours(0, 0, 0, 0);
        const dayAfterTomorrow = new Date(todayStart);
        dayAfterTomorrow.setDate(todayStart.getDate() + 2);
        const twoDaysAgo = new Date(now.getTime() - 48 * 60 * 60 * 1000);

        const [vehicles, driversWithLicenses, pendingTours, pendingRequests] = await Promise.all([
            prisma.vehicle.findMany({
                where: { companyId, status: 'ACTIVE' },
                select: {
                    id: true,
                    vehicleNo: true,
                    currentMileage: true,
                    oilChangeInterval: true,
                    lastOilChangeMileage: true,
                    filterChangeInterval: true,
                    lastFilterChangeMileage: true,
                    washInterval: true,
                    lastWashMileage: true,
                    insuranceExpiry: true,
                    revenueLicenseExpiry: true,
                },
            }),
            prisma.user.findMany({
                where: { companyId, role: 'DRIVER', licenseExpiry: { not: null } },
                select: {
                    id: true,
                    name: true,
                    licenseNo: true,
                    licenseExpiry: true,
                },
            }),
            prisma.booking.findMany({
                where: { companyId, status: 'COMPLETED' },
                select: { id: true, vehicleNo: true, customerName: true },
            }),
            prisma.tripActivity.findMany({
                where: {
                    companyId,
                    type: { in: ['HANDOVER_REQUESTED', 'BREAKDOWN_REPORTED'] },
                    booking: {
                        status: { in: ['CONFIRMED', 'ONGOING', 'OVERDUE'] },
                    },
                },
                include: {
                    booking: {
                        select: {
                            id: true,
                            vehicleNo: true,
                            customerName: true,
                            isEmergencyActive: true,
                            emergencyAcknowledgedAt: true,
                            tripActivities: {
                                where: { type: { in: ['HANDOVER', 'VEHICLE_SWAPPED'] } },
                                select: { type: true, timestamp: true },
                                orderBy: { timestamp: 'desc' },
                                take: 1,
                            },
                        },
                    },
                    driver: {
                        select: { name: true },
                    },
                },
                orderBy: { timestamp: 'desc' },
                take: 10,
            }),
        ]);

        const [upcomingTours, recentExpenses] = await Promise.all([
            prisma.booking.findMany({
                where: { companyId, status: 'CONFIRMED', startDate: { gte: todayStart, lt: dayAfterTomorrow } },
                select: { id: true, vehicleNo: true, customerName: true, startDate: true },
            }),
            prisma.vehicleExpense.findMany({
                where: { companyId, createdAt: { gte: twoDaysAgo } },
                select: { id: true, vehicleNo: true, amount: true, category: true },
            }),
        ]);

        const maintenanceAlerts = vehicles.flatMap((vehicle) => {
            const alerts = [];
            if (vehicle.currentMileage - vehicle.lastOilChangeMileage >= vehicle.oilChangeInterval - 100) alerts.push('Oil Change');
            if (vehicle.currentMileage - vehicle.lastFilterChangeMileage >= vehicle.filterChangeInterval - 100) alerts.push('Filter Change');
            if (vehicle.currentMileage - vehicle.lastWashMileage >= vehicle.washInterval) alerts.push('Wash');
            if (vehicle.insuranceExpiry && (vehicle.insuranceExpiry.getTime() - now.getTime()) / 86_400_000 <= 30) alerts.push('Insurance Expiring');
            if (vehicle.revenueLicenseExpiry && (vehicle.revenueLicenseExpiry.getTime() - now.getTime()) / 86_400_000 <= 30) alerts.push('License Expiring');
            return alerts.length ? [{
                id: `maint-${vehicle.vehicleNo}`,
                entityId: vehicle.id,
                title: vehicle.vehicleNo,
                message: `Maintenance needed: ${alerts.join(', ')}`,
                type: 'MAINTENANCE',
            }] : [];
        });

        const driverLicenseAlerts = driversWithLicenses.flatMap((driver) => {
            if (!driver.licenseExpiry) return [];
            const daysRemaining = Math.ceil((driver.licenseExpiry.getTime() - now.getTime()) / 86_400_000);
            if (daysRemaining > 30) return [];
            return [{
                id: `drv-lic-${driver.id}`,
                entityId: driver.id,
                title: `Driver License: ${driver.name}`,
                message: daysRemaining <= 0
                    ? `Driving license ${driver.licenseNo ? `(${driver.licenseNo}) ` : ''}has EXPIRED!`
                    : `Driving license ${driver.licenseNo ? `(${driver.licenseNo}) ` : ''}expires in ${daysRemaining} day(s).`,
                type: 'DRIVER_LICENSE',
            }];
        });

        const billingAlerts = pendingTours.map((tour) => ({
            id: `bill-${tour.id}`,
            title: tour.vehicleNo,
            message: `Trip ended for ${tour.customerName}. Bill needs to be generated.`,
            type: 'BILLING',
        }));
        const upcomingAlerts = upcomingTours.map((tour) => ({
            id: `upcoming-${tour.id}`,
            title: tour.vehicleNo,
            message: `Tour for ${tour.customerName} starts ${tour.startDate.toDateString() === now.toDateString() ? 'TODAY' : 'TOMORROW'}.`,
            type: 'TOUR',
        }));
        // Group expenses by vehicle
        const expensesByVehicle = recentExpenses.reduce((acc, expense) => {
            if (!acc[expense.vehicleNo]) acc[expense.vehicleNo] = { count: 0, total: 0, latestCategory: expense.category, latestId: expense.id };
            acc[expense.vehicleNo].count += 1;
            acc[expense.vehicleNo].total += expense.amount;
            return acc;
        }, {} as Record<string, { count: number; total: number; latestCategory: string; latestId: string }>);

        const expenseAlerts = Object.entries(expensesByVehicle).map(([vehicleNo, data]) => ({
            id: `exp-${data.latestId}`,
            title: vehicleNo,
            message: data.count > 1 
                ? `${data.count} new expenses logged recently (Total: Rs.${data.total.toLocaleString()}).`
                : `New expense logged: Rs.${data.total.toLocaleString()} for ${data.latestCategory}.`,
            type: 'EXPENSE',
        }));

        const urgentDispatchAlerts = pendingRequests.filter((activity) => {
            const isBreakdown = activity.type === 'BREAKDOWN_REPORTED';

            // If breakdown has been acknowledged in Booking control room state, suppress siren/alarm
            if (isBreakdown) {
                if (activity.booking?.emergencyAcknowledgedAt && new Date(activity.timestamp) <= new Date(activity.booking.emergencyAcknowledgedAt)) {
                    return false;
                }
                if (activity.booking && !activity.booking.isEmergencyActive && activity.booking.emergencyAcknowledgedAt) {
                    return false;
                }
            }

            const latestResolution = activity.booking?.tripActivities?.[0];
            if (!latestResolution) return true;
            return new Date(activity.timestamp) > new Date(latestResolution.timestamp);
        }).map((activity) => {
            const isBreakdown = activity.type === 'BREAKDOWN_REPORTED';
            const vehicle = activity.booking?.vehicleNo || 'Tour';
            const driverName = activity.driver?.name || 'Driver';
            return {
                id: `dispatch-${activity.id}`,
                entityId: activity.booking?.id,
                title: isBreakdown ? `🚨 Breakdown: ${vehicle}` : `⚠️ Handover: ${vehicle}`,
                message: isBreakdown
                    ? `Driver ${driverName} reported a vehicle defect. Action required.`
                    : `Driver ${driverName} requested mid-tour driver handover (${activity.note || ''}).`,
                type: isBreakdown ? 'BREAKDOWN' : 'HANDOVER',
            };
        });

        return NextResponse.json({ 
            success: true, 
            data: { 
                maintenanceAlerts: [
                    ...urgentDispatchAlerts,
                    ...(allowMaintenanceAlerts ? maintenanceAlerts : []),
                    ...driverLicenseAlerts,
                    ...billingAlerts,
                    ...upcomingAlerts,
                    ...expenseAlerts
                ] 
            } 
        });
    } catch (error) {
        console.error('API error fetching notifications:', error);
        return NextResponse.json({ success: false, error: 'Failed to fetch notifications' }, { status: 500 });
    }
}