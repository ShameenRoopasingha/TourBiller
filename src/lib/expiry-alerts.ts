import nodemailer from 'nodemailer';
import { Resend } from 'resend';
import { prisma } from '@/lib/prisma';
import { notifyDriverById } from '@/lib/push-notifications';

export interface ExpiryAlertItem {
    category: 'VEHICLE' | 'DRIVER_LICENSE';
    title: string;
    reasons: string[];
    severity: 'CRITICAL' | 'WARNING';
    driverId?: string;
}

function getResendClient(): Resend | null {
    const apiKey = process.env.RESEND_API_KEY?.trim();
    if (!apiKey || apiKey === 're_123456789') return null;
    return new Resend(apiKey);
}

function getSmtpTransporter() {
    const host = process.env.SMTP_HOST;
    const user = process.env.SMTP_USER || process.env.GMAIL_USER;
    const rawPass = process.env.SMTP_PASS || process.env.GMAIL_APP_PASSWORD || process.env.GMAIL_PASS;
    const pass = rawPass ? rawPass.replace(/\s+/g, '') : '';

    if ((!host || host === 'smtp.gmail.com') && user && pass && user.includes('@gmail.com')) {
        return nodemailer.createTransport({ service: 'gmail', auth: { user, pass } });
    }
    if (!host || !user || !pass) return null;

    const port = parseInt(process.env.SMTP_PORT || '587', 10);
    const secure = process.env.SMTP_SECURE === 'true' || port === 465;
    return nodemailer.createTransport({ host, port, secure, auth: { user, pass } });
}

function daysUntil(target: Date, now: Date): number {
    return Math.ceil((target.getTime() - now.getTime()) / 86_400_000);
}

function escapeHtml(text: string): string {
    return text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

export async function collectCompanyExpiryAlerts(companyId: string, now: Date = new Date()): Promise<ExpiryAlertItem[]> {
    const [vehicles, drivers] = await Promise.all([
        prisma.vehicle.findMany({
            where: { companyId, status: 'ACTIVE' },
            select: {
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
    ]);

    const items: ExpiryAlertItem[] = [];

    for (const v of vehicles) {
        const reasons: string[] = [];
        let severity: 'CRITICAL' | 'WARNING' = 'WARNING';

        if (v.currentMileage - v.lastOilChangeMileage >= v.oilChangeInterval - 100) {
            reasons.push('Oil Change Due');
        }
        if (v.currentMileage - v.lastFilterChangeMileage >= v.filterChangeInterval - 100) {
            reasons.push('Filter Change Due');
        }
        if (v.currentMileage - v.lastWashMileage >= v.washInterval) {
            reasons.push('Wash Due');
        }
        if (v.insuranceExpiry) {
            const d = daysUntil(v.insuranceExpiry, now);
            if (d <= 0) {
                reasons.push('Insurance EXPIRED');
                severity = 'CRITICAL';
            } else if (d <= 30) {
                reasons.push(`Insurance expiring in ${d}d`);
                if (d <= 7) severity = 'CRITICAL';
            }
        }
        if (v.revenueLicenseExpiry) {
            const d = daysUntil(v.revenueLicenseExpiry, now);
            if (d <= 0) {
                reasons.push('Revenue License EXPIRED');
                severity = 'CRITICAL';
            } else if (d <= 30) {
                reasons.push(`Revenue License expiring in ${d}d`);
                if (d <= 7) severity = 'CRITICAL';
            }
        }

        if (reasons.length > 0) {
            items.push({ category: 'VEHICLE', title: v.vehicleNo, reasons, severity });
        }
    }

    for (const driver of drivers) {
        if (!driver.licenseExpiry) continue;
        const d = daysUntil(driver.licenseExpiry, now);
        if (d <= 30) {
            const label = driver.licenseNo ? `${driver.name} (${driver.licenseNo})` : driver.name;
            items.push({
                category: 'DRIVER_LICENSE',
                title: label,
                reasons: [d <= 0 ? 'Driving License EXPIRED' : `Driving License expiring in ${d}d`],
                severity: d <= 7 ? 'CRITICAL' : 'WARNING',
                driverId: driver.id,
            });
        }
    }

    return items;
}

async function sendDigestEmail(params: {
    to: string;
    companyName: string;
    items: ExpiryAlertItem[];
}): Promise<{ delivered: boolean; channel: string; error?: string }> {
    const { to, companyName, items } = params;
    const subject = `[VIGIL Alert] ${items.length} Compliance & Service Reminder(s) - ${companyName}`;
    const rowsHtml = items
        .map(
            (item) =>
                `<tr>
                    <td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;font-weight:600;color:#0f172a;">${escapeHtml(item.title)}</td>
                    <td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;color:${item.severity === 'CRITICAL' ? '#dc2626' : '#d97706'};font-weight:600;">${escapeHtml(item.severity)}</td>
                    <td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;color:#334155;">${escapeHtml(item.reasons.join(', '))}</td>
                </tr>`
        )
        .join('');

    const html = `<!DOCTYPE html><html><body style="font-family:Arial,sans-serif;background:#f8fafc;padding:24px;">
        <div style="max-width:640px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden;">
            <div style="background:#0f172a;color:#ffffff;padding:20px 24px;">
                <div style="font-size:12px;color:#38bdf8;font-weight:700;text-transform:uppercase;">VIGIL Fleet &amp; Compliance Radar</div>
                <h2 style="margin:6px 0 0;font-size:18px;">Proactive Expiry &amp; Maintenance Digest</h2>
            </div>
            <div style="padding:20px 24px;">
                <p style="margin:0 0 16px;color:#334155;font-size:14px;">Hello ${escapeHtml(companyName)}, the following vehicles or drivers require renewal or servicing attention:</p>
                <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;font-size:13px;">
                    <thead>
                        <tr style="background:#f1f5f9;text-align:left;">
                            <th style="padding:10px 12px;">Vehicle / Driver</th>
                            <th style="padding:10px 12px;">Priority</th>
                            <th style="padding:10px 12px;">Action Required</th>
                        </tr>
                    </thead>
                    <tbody>${rowsHtml}</tbody>
                </table>
            </div>
        </div>
    </body></html>`;

    const resend = getResendClient();
    if (resend) {
        try {
            const fromAddress = process.env.EMAIL_FROM || 'VIGIL Alerts <onboarding@resend.dev>';
            const { error } = await resend.emails.send({ from: fromAddress, to: [to], subject, html });
            if (!error) return { delivered: true, channel: 'resend' };
        } catch (err) {
            console.warn('[EXPIRY DIGEST] Resend failed:', err);
        }
    }

    const transporter = getSmtpTransporter();
    if (transporter) {
        try {
            const fromAddress = process.env.SMTP_FROM || `"VIGIL Fleet Alerts" <noreply@vigil.app>`;
            await transporter.sendMail({ from: fromAddress, to, subject, html });
            return { delivered: true, channel: 'smtp' };
        } catch (err) {
            console.warn('[EXPIRY DIGEST] SMTP failed:', err);
        }
    }

    return { delivered: false, channel: 'console', error: 'No email provider configured' };
}

export async function runCompanyExpiryDigest(targetCompanyId?: string) {
    const companies = await prisma.businessProfile.findMany({
        where: targetCompanyId ? { id: targetCompanyId } : undefined,
        select: {
            id: true,
            companyName: true,
            email: true,
            users: {
                where: { role: { in: ['OWNER', 'ADMIN'] } },
                select: { email: true },
                take: 1,
            },
        },
    });

    const summary: Array<{
        companyId: string;
        companyName: string;
        recipient: string | null;
        alertCount: number;
        emailDelivered: boolean;
        channel: string;
        driverPushesSent: number;
    }> = [];

    for (const company of companies) {
        const items = await collectCompanyExpiryAlerts(company.id);
        if (items.length === 0) continue;

        const recipient = company.email?.trim() || company.users[0]?.email || null;
        let emailDelivered = false;
        let channel = 'none';

        if (recipient) {
            const sendRes = await sendDigestEmail({
                to: recipient,
                companyName: company.companyName,
                items,
            });
            emailDelivered = sendRes.delivered;
            channel = sendRes.channel;
        }

        let driverPushesSent = 0;
        for (const item of items) {
            if (item.category === 'DRIVER_LICENSE' && item.driverId && item.severity === 'CRITICAL') {
                const pushRes = await notifyDriverById(item.driverId, {
                    title: 'Driving License Renewal Reminder',
                    body: item.reasons.join(', '),
                    data: { type: 'LICENSE_EXPIRY' },
                });
                if (pushRes.sent) driverPushesSent += 1;
            }
        }

        summary.push({
            companyId: company.id,
            companyName: company.companyName,
            recipient,
            alertCount: items.length,
            emailDelivered,
            channel,
            driverPushesSent,
        });
    }

    return summary;
}
