import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { hashOpaqueToken } from '@/lib/crypto-utils';
import { enforceApiRateLimit } from '@/lib/api-rate-limit';

export const dynamic = 'force-dynamic';

const PUBLIC_MILESTONE_TYPES = new Set(['START', 'STOP', 'HOTEL_CHECKIN', 'RESUME', 'END']);

export async function GET(req: Request, { params }: { params: Promise<{ token: string }> }) {
    try {
        const rl = await enforceApiRateLimit(req, {
            prefix: 'guest-track',
            maxAttempts: 60,
            windowMs: 60 * 1000,
        });
        if (rl.limited) return rl.response;

        const { token } = await params;
        const cleanToken = (token || '').trim();
        if (!/^[a-f0-9]{32,128}$/i.test(cleanToken)) {
            return NextResponse.json({ success: false, error: 'Invalid tracking link.' }, { status: 404 });
        }

        const tokenHash = hashOpaqueToken(cleanToken);
        const booking = await prisma.booking.findUnique({
            where: { guestTrackingTokenHash: tokenHash },
            select: {
                id: true,
                vehicleNo: true,
                customerName: true,
                startDate: true,
                endDate: true,
                destination: true,
                pickupLocation: true,
                dropLocation: true,
                status: true,
                lastLat: true,
                lastLon: true,
                lastHeading: true,
                lastSpeed: true,
                lastLocationAt: true,
                routePolyline: true,
                guestTrackingEnabled: true,
                guestTrackingExpiresAt: true,
                company: {
                    select: {
                        companyName: true,
                        logoUrl: true,
                        phone: true,
                    },
                },
                vehicle: {
                    select: {
                        model: true,
                        category: true,
                        acType: true,
                        seats: true,
                    },
                },
                driver: {
                    select: {
                        name: true,
                        phone: true,
                        lastLat: true,
                        lastLon: true,
                        lastLocationAt: true,
                        isLiveTracking: true,
                    },
                },
                tripActivities: {
                    where: { type: { in: Array.from(PUBLIC_MILESTONE_TYPES) } },
                    orderBy: { timestamp: 'desc' },
                    take: 8,
                    select: {
                        id: true,
                        type: true,
                        timestamp: true,
                    },
                },
            },
        });

        if (!booking || !booking.guestTrackingEnabled || booking.status === 'CANCELLED') {
            return NextResponse.json(
                { success: false, error: 'This live trip link is no longer active.' },
                { status: 404, headers: { 'Cache-Control': 'no-store' } }
            );
        }

        if (booking.guestTrackingExpiresAt && booking.guestTrackingExpiresAt < new Date()) {
            return NextResponse.json(
                { success: false, error: 'This live trip link has expired.' },
                { status: 410, headers: { 'Cache-Control': 'no-store' } }
            );
        }

        const lat = booking.lastLat ?? booking.driver?.lastLat ?? null;
        const lon = booking.lastLon ?? booking.driver?.lastLon ?? null;
        const locationAt = booking.lastLocationAt ?? booking.driver?.lastLocationAt ?? null;
        const isFresh = Boolean(locationAt && Date.now() - new Date(locationAt).getTime() <= 5 * 60 * 1000);

        return NextResponse.json(
            {
                success: true,
                data: {
                    company: booking.company,
                    trip: {
                        customerName: booking.customerName,
                        vehicleNo: booking.vehicleNo,
                        status: booking.status,
                        destination: booking.destination,
                        pickupLocation: booking.pickupLocation,
                        dropLocation: booking.dropLocation,
                        startDate: booking.startDate.toISOString(),
                        endDate: booking.endDate?.toISOString() || null,
                        expiresAt: booking.guestTrackingExpiresAt?.toISOString() || null,
                    },
                    vehicle: booking.vehicle,
                    driver: booking.driver
                        ? {
                              name: booking.driver.name,
                              phone: booking.driver.phone || null,
                              isLiveTracking: booking.driver.isLiveTracking,
                          }
                        : null,
                    liveLocation: {
                        lat,
                        lon,
                        heading: booking.lastHeading ?? 0,
                        speed: booking.lastSpeed ?? 0,
                        lastLocationAt: locationAt ? new Date(locationAt).toISOString() : null,
                        isFresh,
                    },
                    routePolyline: booking.routePolyline,
                    milestones: booking.tripActivities.map((m) => ({
                        id: m.id,
                        type: m.type,
                        timestamp: m.timestamp.toISOString(),
                    })),
                },
            },
            { headers: { 'Cache-Control': 'no-store' } }
        );
    } catch (error) {
        console.error('Guest tracking GET error:', error);
        return NextResponse.json({ success: false, error: 'Unable to load trip tracking' }, { status: 500 });
    }
}
