import { NextResponse } from 'next/server';
import { z } from 'zod';
import { requireAdmin } from '@/lib/auth-guard';
import { prisma } from '@/lib/prisma';
import { sendDocumentEmail } from '@/lib/email-service';
import { enforceApiRateLimit } from '@/lib/api-rate-limit';
import { formatApiErrorResponse } from '@/lib/error-handler';

const EmailSendRequestSchema = z.object({
    to: z.string().trim().email('A valid recipient email address is required.').max(160),
    subject: z.string().trim().max(200).optional(),
    message: z.string().trim().max(2000).optional(),
    documentType: z.enum(['quotation', 'bill'], {
        message: 'Invalid document type. Must be quotation or bill.',
    }),
    documentId: z.string().trim().min(1, 'Document ID is required.').max(100),
    pdfBase64: z.string().max(10_000_000, 'PDF attachment is too large.').optional(),
    filename: z.string().trim().max(150).optional(),
});

export async function POST(req: Request) {
    try {
        const authCheck = await requireAdmin();
        if (!authCheck.authorized) {
            const isUnauthorized =
                authCheck.error === 'Not authenticated' ||
                authCheck.error.includes('revoked');
            return NextResponse.json(
                { success: false, error: authCheck.error },
                { status: isUnauthorized ? 401 : 403 }
            );
        }

        const rl = await enforceApiRateLimit(req, {
            prefix: 'email-send',
            identifier: `${authCheck.companyId}:${authCheck.userId}`,
            maxAttempts: 30,
            windowMs: 15 * 60 * 1000,
        });
        if (rl.limited) return rl.response;

        const rawBody = await req.json().catch(() => null);
        const parsed = EmailSendRequestSchema.safeParse(rawBody);
        if (!parsed.success) {
            return NextResponse.json(
                { success: false, error: parsed.error.issues[0]?.message || 'Invalid email request.' },
                { status: 400 }
            );
        }
        const {
            to,
            subject,
            message,
            documentType,
            documentId,
            pdfBase64,
            filename,
        } = parsed.data;

        const companyId = authCheck.companyId;
        const profile = await prisma.businessProfile.findUnique({ where: { id: companyId } });

        const appBaseUrl = (process.env.NEXT_PUBLIC_APP_URL || '').replace(/\/+$/, '');
        const origin = appBaseUrl.startsWith('http://') || appBaseUrl.startsWith('https://') ? appBaseUrl : '';

        if (documentType === 'quotation') {
            const quotation = await prisma.quotation.findFirst({
                where: {
                    id: documentId,
                    ...(companyId ? { companyId } : {}),
                },
                include: {
                    tourSchedule: true,
                },
            });

            if (!quotation) {
                return NextResponse.json(
                    { success: false, error: 'Quotation not found.' },
                    { status: 404 }
                );
            }

            const dates = (quotation.startDate && quotation.endDate)
                ? `${new Date(quotation.startDate).toLocaleDateString('en-GB')} - ${new Date(quotation.endDate).toLocaleDateString('en-GB')}`
                : undefined;

            const onlineUrl = origin ? `${origin}/quotations/${quotation.id}/print` : undefined;

            const result = await sendDocumentEmail({
                to,
                subject,
                documentType: 'quotation',
                documentNumber: quotation.quotationNumber,
                customerName: quotation.customerName,
                totalAmount: quotation.totalAmount,
                advanceAmount: quotation.advanceAmount || 0,
                currency: profile?.currency || 'LKR',
                tourName: quotation.tourSchedule?.name || (quotation.pickupLocation && quotation.dropLocation ? `${quotation.pickupLocation} to ${quotation.dropLocation}` : undefined),
                vehicleNo: quotation.vehicleNo || undefined,
                dates,
                onlineUrl,
                customMessage: message,
                companyName: profile?.companyName,
                companyEmail: profile?.email || undefined,
                companyPhone: profile?.phone || undefined,
                companyAddress: profile?.address || undefined,
                pdfBase64,
                filename: filename || `Quotation-${quotation.quotationNumber}.pdf`,
            });

            if (!result.success) {
                return NextResponse.json(
                    { success: false, error: result.error, isKeyMissing: result.isKeyMissing },
                    { status: result.isKeyMissing ? 422 : 500 }
                );
            }

            return NextResponse.json({
                success: true,
                message: `Quotation #${quotation.quotationNumber} has been successfully sent to ${to}.`,
                messageId: result.messageId,
            });
        } else {
            // Bill / Receipt
            const bill = await prisma.bill.findFirst({
                where: {
                    id: documentId,
                    ...(companyId ? { companyId } : {}),
                },
            });

            if (!bill) {
                return NextResponse.json(
                    { success: false, error: 'Invoice/Bill not found.' },
                    { status: 404 }
                );
            }

            const dates = (bill.startDate && bill.endDate)
                ? `${new Date(bill.startDate).toLocaleDateString('en-GB')} - ${new Date(bill.endDate).toLocaleDateString('en-GB')}`
                : undefined;

            const onlineUrl = origin ? `${origin}/bills/${bill.id}/print` : undefined;

            const result = await sendDocumentEmail({
                to,
                subject,
                documentType: 'bill',
                documentNumber: bill.billNumber,
                customerName: bill.customerName,
                totalAmount: bill.totalAmount,
                advanceAmount: bill.advanceAmount || 0,
                currency: bill.currency || profile?.currency || 'LKR',
                tourName: bill.route,
                vehicleNo: bill.vehicleNo,
                dates,
                onlineUrl,
                customMessage: message,
                companyName: profile?.companyName,
                companyEmail: profile?.email || undefined,
                companyPhone: profile?.phone || undefined,
                companyAddress: profile?.address || undefined,
                pdfBase64,
                filename: filename || `Invoice-${bill.billNumber}.pdf`,
            });

            if (!result.success) {
                return NextResponse.json(
                    { success: false, error: result.error, isKeyMissing: result.isKeyMissing },
                    { status: result.isKeyMissing ? 422 : 500 }
                );
            }

            return NextResponse.json({
                success: true,
                message: `Invoice #${bill.billNumber} has been successfully sent to ${to}.`,
                messageId: result.messageId,
            });
        }
    } catch (err: unknown) {
        return formatApiErrorResponse(err, 'Failed to send email. Please try again later.');
    }
}
