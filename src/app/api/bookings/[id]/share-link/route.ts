import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { requireAdmin } from '@/lib/auth-guard';
import { hashOpaqueToken } from '@/lib/crypto-utils';
import { enforceApiRateLimit } from '@/lib/api-rate-limit';
import { recordAuditLog } from '@/lib/audit';
import { revalidatePath } from 'next/cache';

const ShareLinkRequestSchema = z.object({
    expiryHours: z.coerce.number().int().min(1).max(720).optional().default(72),
});

function resolveAppOrigin(): string {
    const envUrl = process.env.NEXT_PUBLIC_APP_URL?.trim();
    if (envUrl) {
        try {
            const parsed = new URL(envUrl);
            if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
                return parsed.origin;
            }
        } catch {
            // Fall through to canonical default
        }
    }
    return 'https://vigil.bitgard.tech';
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    try {
        const authCheck = await requireAdmin();
        if (!authCheck.authorized) {
            return NextResponse.json({ success: false, error: authCheck.error }, { status: 401 });
        }

        const rl = await enforceApiRateLimit(req, {
            prefix: 'vigil-booking-share-link',
            identifier: `${authCheck.companyId}:${authCheck.userId}`,
            maxAttempts: 30,
            windowMs: 15 * 60 * 1000,
        });
        if (rl.limited) return rl.response;

        const { id } = await params;
        const rawBody = await req.json().catch(() => ({}));
        const parsed = ShareLinkRequestSchema.safeParse(rawBody);
        const expiryHours = parsed.success ? parsed.data.expiryHours : 72;

        const booking = await prisma.booking.findFirst({
            where: { id, companyId: authCheck.companyId },
            select: { id: true, status: true, endDate: true, startDate: true, vehicleNo: true, customerName: true },
        });

        if (!booking) {
            return NextResponse.json({ success: false, error: 'Booking not found' }, { status: 404 });
        }
        if (booking.status === 'CANCELLED') {
            return NextResponse.json({ success: false, error: 'Cannot share tracking link for a cancelled booking' }, { status: 400 });
        }

        const rawToken = crypto.randomBytes(32).toString('hex');
        const tokenHash = hashOpaqueToken(rawToken);
        const now = Date.now();
        const requestedExpiry = now + expiryHours * 3600 * 1000;
        const tripEndMs = booking.endDate
            ? booking.endDate.getTime() + 24 * 3600 * 1000
            : booking.startDate.getTime() + 48 * 3600 * 1000;
        const expiresAt = new Date(Math.max(requestedExpiry, tripEndMs));

        await prisma.booking.update({
            where: { id: booking.id },
            data: {
                guestTrackingTokenHash: tokenHash,
                guestTrackingExpiresAt: expiresAt,
                guestTrackingEnabled: true,
            },
        });

        await recordAuditLog({
            companyId: authCheck.companyId,
            actorId: authCheck.userId,
            actorRole: authCheck.role,
            action: 'GUEST_TRACKING_LINK_CREATED',
            resourceType: 'Booking',
            resourceId: booking.id,
            metadata: { vehicleNo: booking.vehicleNo, expiresAt: expiresAt.toISOString() },
        });

        revalidatePath(`/bookings/${booking.id}`);
        const shareUrl = `${resolveAppOrigin()}/track/${rawToken}`;

        return NextResponse.json({
            success: true,
            data: {
                shareUrl,
                expiresAt: expiresAt.toISOString(),
            },
        });
    } catch (err) {
        console.error('Guest tracking link creation error:', err);
        return NextResponse.json({ success: false, error: 'Failed to generate tracking link' }, { status: 500 });
    }
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    try {
        const authCheck = await requireAdmin();
        if (!authCheck.authorized) {
            return NextResponse.json({ success: false, error: authCheck.error }, { status: 401 });
        }

        const { id } = await params;
        const updated = await prisma.booking.updateMany({
            where: { id, companyId: authCheck.companyId },
            data: {
                guestTrackingEnabled: false,
                guestTrackingTokenHash: null,
                guestTrackingExpiresAt: null,
            },
        });

        if (updated.count === 0) {
            return NextResponse.json({ success: false, error: 'Booking not found' }, { status: 404 });
        }

        await recordAuditLog({
            companyId: authCheck.companyId,
            actorId: authCheck.userId,
            actorRole: authCheck.role,
            action: 'GUEST_TRACKING_LINK_REVOKED',
            resourceType: 'Booking',
            resourceId: id,
        });

        revalidatePath(`/bookings/${id}`);
        return NextResponse.json({ success: true });
    } catch (err) {
        console.error('Guest tracking link revocation error:', err);
        return NextResponse.json({ success: false, error: 'Failed to revoke tracking link' }, { status: 500 });
    }
}
