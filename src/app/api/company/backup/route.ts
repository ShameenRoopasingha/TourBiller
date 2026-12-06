import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requireAdmin } from '@/lib/auth-guard';
import { recordAuditLog } from '@/lib/audit';
import { getClientIp, hashIpAddress, buildSafeContentDisposition } from '@/lib/security';
import { enforceApiRateLimit } from '@/lib/api-rate-limit';

const MAX_BACKUP_ROWS = 5000;

export async function GET(request: NextRequest) {
  try {
    // URL එකෙන් companyId එක ගන්න
    const searchParams = request.nextUrl.searchParams;
    const companyId = searchParams.get('companyId');

    if (!companyId) {
      return NextResponse.json({ error: 'Company ID is required' }, { status: 400 });
    }

    const authCheck = await requireAdmin();
    if (!authCheck.authorized || authCheck.companyId !== companyId) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
    }

    const rl = await enforceApiRateLimit(request, {
      prefix: 'company-backup',
      identifier: companyId,
      maxAttempts: 15,
      windowMs: 15 * 60 * 1000,
    });
    if (rl.limited) return rl.response;

    // අදාල Business එකේ සියලුම data DB එකෙන් ගන්න
    const businessInfo = await prisma.businessProfile.findUnique({ where: { id: companyId } });
    const [users, vehicles] = await Promise.all([
      prisma.user.findMany({
        where: { companyId },
        select: {
          id: true,
          companyId: true,
          name: true,
          email: true,
          role: true,
          avatarUrl: true,
          phone: true,
          emailVerified: true,
          createdAt: true,
          updatedAt: true,
        },
      }),
      prisma.vehicle.findMany({ where: { companyId }, take: MAX_BACKUP_ROWS }),
    ]);
    const [customers, bookings] = await Promise.all([
      prisma.customer.findMany({ where: { companyId }, take: MAX_BACKUP_ROWS }),
      prisma.booking.findMany({ where: { companyId }, take: MAX_BACKUP_ROWS }),
    ]);
    const [quotations, tourSchedules] = await Promise.all([
      prisma.quotation.findMany({ where: { companyId }, take: MAX_BACKUP_ROWS }),
      prisma.tourSchedule.findMany({ where: { companyId }, take: MAX_BACKUP_ROWS }),
    ]);
    const [expenses, activities] = await Promise.all([
      prisma.vehicleExpense.findMany({ where: { companyId }, take: MAX_BACKUP_ROWS }),
      prisma.tripActivity.findMany({ where: { companyId }, take: MAX_BACKUP_ROWS }),
    ]);

    if (!businessInfo) {
      return NextResponse.json({ error: 'Business not found' }, { status: 404 });
    }

    await recordAuditLog({
      companyId,
      actorId: authCheck.userId,
      actorRole: authCheck.role,
      action: 'COMPANY_BACKUP_JSON',
      resourceType: 'BusinessProfile',
      resourceId: companyId,
      ipAddress: hashIpAddress(getClientIp(request)),
    });

    // මේ ඔක්කොම එකතු කරලා එක object එකක් හදනවා
    const fullBackup = {
      generatedAt: new Date().toISOString(),
      business: businessInfo,
      data: {
        users,
        vehicles,
        customers,
        bookings,
        quotations,
        tourSchedules,
        expenses,
        activities
      }
    };

    // Backup එක JSON format එකෙන් download වෙන්න දෙනවා
    // (සම්පූර්ණ business backup එකකට ගොඩක් tables තියෙන නිසා JSON තමයි වඩාත් සුදුසු)
    return new NextResponse(JSON.stringify(fullBackup, null, 2), {
      headers: {
        'Content-Type': 'application/json',
        'Content-Disposition': buildSafeContentDisposition(`Business_Backup_${businessInfo.companyName || companyId}`, 'json'),
        'Cache-Control': 'no-store',
      },
    });

  } catch (error) {
    console.error('Error generating backup:', error);
    return NextResponse.json({ error: 'Failed to generate backup' }, { status: 500 });
  }
}
