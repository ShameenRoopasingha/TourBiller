import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import bcrypt from 'bcryptjs';
import { signDriverAccessToken } from '@/lib/jwt';
import { validatePasswordAgainstPolicy } from '@/lib/password-policy';
import { createUserSession, revokeAllUserSessions } from '@/lib/sessions';
import { recordSecurityEvent } from '@/lib/audit';
import { checkDistributedRateLimit } from '@/lib/rate-limit';
import { authenticateBearerOrSession, getClientIp } from '@/lib/security';
import { z } from 'zod';

const DriverProfileUpdateSchema = z.object({
    name: z.string().trim().min(1, 'Name cannot be empty').max(120, 'Name must not exceed 120 characters').optional(),
    avatarUrl: z
        .string()
        .trim()
        .max(500, 'Avatar URL is too long')
        .refine((val) => val === '' || val.startsWith('https://') || val.startsWith('/'), {
            message: 'Avatar URL must be an HTTPS URL or relative path',
        })
        .optional()
        .nullable(),
    email: z.string().trim().toLowerCase().email('Invalid email address format').max(160).optional().or(z.literal('')),
    currentPassword: z.string().max(200).optional(),
    newPassword: z
        .string()
        .min(8, 'New password must be at least 8 characters long')
        .max(72, 'New password must not exceed 72 characters')
        .optional(),
});

// GET: Fetch current driver's profile information
export async function GET(req: Request) {
    try {
        const authRes = await authenticateBearerOrSession(req, ['DRIVER']);
        if (!authRes.authenticated) {
            return NextResponse.json({ success: false, error: 'Unauthorized: Driver access required' }, { status: authRes.status });
        }
        const driverId = authRes.userId;

        const user = await prisma.user.findUnique({
            where: { id: driverId },
            include: { company: true },
        });

        if (!user || user.role !== 'DRIVER') {
            return NextResponse.json({ success: false, error: 'Driver profile not found' }, { status: 404 });
        }

        return NextResponse.json({
            success: true,
            data: {
                id: user.id,
                name: user.name,
                email: user.email,
                avatarUrl: user.avatarUrl || null,
                role: user.role,
                companyId: user.company?.id || user.companyId,
                companyName: user.company?.companyName || 'Tour Transport Company',
                companyLogoUrl: user.company?.logoUrl || null,
                companyPhone: user.company?.phone || null,
            },
        });
    } catch (error) {
        console.error('Fetch driver profile error:', error);
        return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 });
    }
}

// PUT: Update driver's email and/or password
export async function PUT(req: Request) {
    try {
        const authRes = await authenticateBearerOrSession(req, ['DRIVER']);
        if (!authRes.authenticated) {
            return NextResponse.json({ success: false, error: 'Unauthorized: Driver access required' }, { status: authRes.status });
        }
        const driverId = authRes.userId;

        const ip = getClientIp(req);
        const { limited, retryAfterMs } = await checkDistributedRateLimit(`driver-profile-update:${driverId}:${ip}`, 15, 15 * 60 * 1000);
        if (limited) {
            const retryMinutes = Math.ceil(retryAfterMs / 60000);
            return NextResponse.json(
                { success: false, error: `Too many profile update requests. Please wait ${retryMinutes} minute(s).` },
                { status: 429 }
            );
        }

        const body = await req.json();
        const parsed = DriverProfileUpdateSchema.safeParse(body);
        if (!parsed.success) {
            return NextResponse.json({ 
                success: false, 
                error: parsed.error.issues[0]?.message || 'Invalid input data' 
            }, { status: 400 });
        }

        const { name, avatarUrl, email, currentPassword, newPassword } = parsed.data;

        const driver = await prisma.user.findUnique({
            where: { id: driverId },
            include: { company: true }
        });

        if (!driver || driver.role !== 'DRIVER') {
            return NextResponse.json({ success: false, error: 'Driver not found' }, { status: 404 });
        }

        const updateData: {
            name?: string;
            avatarUrl?: string | null;
            email?: string;
            password?: string;
            tokenVersion?: { increment: number };
        } = {};

        // 1. Name update
        if (name && name.trim() && name.trim() !== driver.name) {
            updateData.name = name.trim();
        }

        // 2. Avatar / Profile Picture update
        if (avatarUrl !== undefined && avatarUrl !== driver.avatarUrl) {
            updateData.avatarUrl = avatarUrl;
        }

        const normalizedEmail = email?.trim().toLowerCase();
        const isEmailChanging = Boolean(normalizedEmail && normalizedEmail !== driver.email.toLowerCase());
        const isPasswordChanging = Boolean(newPassword);

        // Require current password re-authentication for any credential change (ASVS 7.5.1)
        if (isEmailChanging || isPasswordChanging) {
            if (!currentPassword) {
                return NextResponse.json(
                    { success: false, error: 'Current password is required to change email or password' },
                    { status: 400 }
                );
            }

            const isPasswordValid = await bcrypt.compare(currentPassword, driver.password);
            if (!isPasswordValid) {
                await recordSecurityEvent({
                    event: 'DRIVER_PROFILE_REAUTH_FAILED',
                    outcome: 'FAILURE',
                    severity: 'WARN',
                    companyId: driver.companyId,
                    actorId: driver.id,
                    actorRole: driver.role,
                    resourceType: 'User',
                    resourceId: driver.id,
                    ipAddress: ip,
                    reason: 'incorrect_current_password',
                });
                return NextResponse.json(
                    { success: false, error: 'The current password you entered is incorrect' },
                    { status: 400 }
                );
            }
        }

        // 3. Email update validation
        if (isEmailChanging && normalizedEmail) {
            const existingEmailUser = await prisma.user.findUnique({
                where: { email: normalizedEmail },
            });

            if (existingEmailUser && existingEmailUser.id !== driver.id) {
                return NextResponse.json(
                    { success: false, error: 'This email address is already in use by another user' },
                    { status: 409 }
                );
            }

            updateData.email = normalizedEmail;
            updateData.tokenVersion = { increment: 1 };
        }

        // 4. Password change validation (ASVS 6.1/6.2)
        if (newPassword) {
            const policy = await validatePasswordAgainstPolicy(newPassword, {
                email: driver.email,
                name: driver.name,
                companyName: driver.company?.companyName,
            });
            if (!policy.valid) {
                return NextResponse.json(
                    { success: false, error: policy.error || 'Password does not meet security policy' },
                    { status: 400 }
                );
            }

            const sameAsCurrent = await bcrypt.compare(newPassword, driver.password);
            if (sameAsCurrent) {
                return NextResponse.json(
                    { success: false, error: 'New password must be different from your current password' },
                    { status: 400 }
                );
            }

            const hashedPassword = await bcrypt.hash(newPassword, 12);
            updateData.password = hashedPassword;
            updateData.tokenVersion = { increment: 1 };
        }

        // If no changes provided
        if (Object.keys(updateData).length === 0) {
            return NextResponse.json({
                success: true,
                message: 'No changes were requested',
                data: {
                    driver: {
                        id: driver.id,
                        name: driver.name,
                        email: driver.email,
                        avatarUrl: driver.avatarUrl || null,
                        companyId: driver.company?.id || driver.companyId,
                        companyName: driver.company?.companyName || 'Tour Transport Company',
                        companyLogoUrl: driver.company?.logoUrl || null,
                        companyPhone: driver.company?.phone || null,
                    }
                }
            });
        }

        // Update database record
        const updatedDriver = await prisma.user.update({
            where: { id: driverId },
            data: updateData,
            include: { company: true }
        });

        let token: string | undefined;
        if (isEmailChanging || isPasswordChanging) {
            await revokeAllUserSessions(updatedDriver.id);
            const mobileSession = await createUserSession({
                userId: updatedDriver.id,
                companyId: updatedDriver.companyId,
                clientType: 'MOBILE',
                deviceLabel: 'Vigil Driver Mobile App',
                ipAddress: ip,
            });
            token = signDriverAccessToken({
                id: updatedDriver.id,
                companyId: updatedDriver.companyId,
                role: updatedDriver.role,
                tokenVersion: updatedDriver.tokenVersion ?? 0,
                sessionId: mobileSession.tokenId,
            });
            await recordSecurityEvent({
                event: isPasswordChanging ? 'DRIVER_PASSWORD_CHANGED' : 'DRIVER_EMAIL_CHANGED',
                outcome: 'SUCCESS',
                companyId: updatedDriver.companyId,
                actorId: updatedDriver.id,
                actorRole: updatedDriver.role,
                resourceType: 'User',
                resourceId: updatedDriver.id,
                ipAddress: ip,
            });
        }

        return NextResponse.json({
            success: true,
            message: 'Profile updated successfully',
            data: {
                ...(token ? { token } : {}),
                driver: {
                    id: updatedDriver.id,
                    name: updatedDriver.name,
                    email: updatedDriver.email,
                    avatarUrl: updatedDriver.avatarUrl || null,
                    companyId: updatedDriver.company?.id || updatedDriver.companyId,
                    companyName: updatedDriver.company?.companyName || 'Tour Transport Company',
                    companyLogoUrl: updatedDriver.company?.logoUrl || null,
                    companyPhone: updatedDriver.company?.phone || null,
                }
            }
        });
    } catch (error) {
        console.error('Update driver profile error:', error);
        return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 });
    }
}
