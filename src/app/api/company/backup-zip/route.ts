import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requireAdmin } from '@/lib/auth-guard';
import { escapeCsvCell, getClientIp, hashIpAddress, buildSafeContentDisposition } from '@/lib/security';
import { recordAuditLog } from '@/lib/audit';
import { enforceApiRateLimit } from '@/lib/api-rate-limit';
import JSZip from 'jszip';

const MAX_ZIP_BACKUP_ROWS = 5000;

// CSV එකක් විදියට JSON array එකක් convert කරන function එක
function toCsv<T extends object>(data: T[]) {
  if (!data || data.length === 0) return '';
  const headers = Object.keys(data[0] as Record<string, unknown>);
  const csvRows = [headers.map((h) => escapeCsvCell(h)).join(',')];
  for (const row of data) {
    const record = row as Record<string, unknown>;
    const values = headers.map((header) => escapeCsvCell(record[header]));
    csvRows.push(values.join(','));
  }
  return csvRows.join('\n');
}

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
      prefix: 'company-backup-zip',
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
      prisma.vehicle.findMany({ where: { companyId }, take: MAX_ZIP_BACKUP_ROWS }),
    ]);
    const [customers, bookings] = await Promise.all([
      prisma.customer.findMany({ where: { companyId }, take: MAX_ZIP_BACKUP_ROWS }),
      prisma.booking.findMany({ where: { companyId }, take: MAX_ZIP_BACKUP_ROWS }),
    ]);
    const [quotations, tourSchedules] = await Promise.all([
      prisma.quotation.findMany({ where: { companyId }, take: MAX_ZIP_BACKUP_ROWS }),
      prisma.tourSchedule.findMany({ where: { companyId }, take: MAX_ZIP_BACKUP_ROWS }),
    ]);
    const [expenses, activities] = await Promise.all([
      prisma.vehicleExpense.findMany({ where: { companyId }, take: MAX_ZIP_BACKUP_ROWS }),
      prisma.tripActivity.findMany({ where: { companyId }, take: MAX_ZIP_BACKUP_ROWS }),
    ]);

    if (!businessInfo) {
      return NextResponse.json({ error: 'Business not found' }, { status: 404 });
    }

    // අලුත් JSZip object එකක් හදනවා
    const zip = new JSZip();
    
    // Business profile එකේ විස්තර JSON එකක් විදියටම ZIP එකට දානවා (CSV කරන්න අමාරු නිසා)
    zip.file('business_info.json', JSON.stringify(businessInfo, null, 2));

    // හැම table එකක්ම වෙන වෙනම CSV files විදියට ZIP එකට ඇතුලත් කරනවා
    if (users.length) zip.file('users.csv', toCsv(users));
    if (vehicles.length) zip.file('vehicles.csv', toCsv(vehicles));
    if (customers.length) zip.file('customers.csv', toCsv(customers));
    if (bookings.length) zip.file('bookings.csv', toCsv(bookings));
    if (quotations.length) zip.file('quotations.csv', toCsv(quotations));
    if (tourSchedules.length) zip.file('tour_schedules.csv', toCsv(tourSchedules));
    if (expenses.length) zip.file('expenses.csv', toCsv(expenses));
    if (activities.length) zip.file('activities.csv', toCsv(activities));

    // සම්පූර්ණ ZIP file එක generate කරනවා
    const zipContent = await zip.generateAsync({ type: 'nodebuffer' });

    await recordAuditLog({
      companyId,
      actorId: authCheck.userId,
      actorRole: authCheck.role,
      action: 'COMPANY_BACKUP_ZIP',
      resourceType: 'BusinessProfile',
      resourceId: companyId,
      ipAddress: hashIpAddress(getClientIp(request)),
    });

    // ZIP file එක download වෙන්න return කරනවා
    return new NextResponse(new Uint8Array(zipContent), {
      headers: {
        'Content-Type': 'application/zip',
        'Content-Disposition': buildSafeContentDisposition(`Business_Backup_${businessInfo.companyName || companyId}`, 'zip'),
        'Cache-Control': 'no-store',
      },
    });

  } catch (error) {
    console.error('Error generating ZIP backup:', error);
    return NextResponse.json({ error: 'Failed to generate ZIP backup' }, { status: 500 });
  }
}
