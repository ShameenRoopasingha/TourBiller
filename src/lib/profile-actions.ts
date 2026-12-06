'use server';

import { requireAuth } from '@/lib/auth-guard';
import { prisma } from '@/lib/prisma';
import bcrypt from 'bcrypt';
import { type ActionResult, ProfileUpdateSchema, PasswordChangeSchema } from '@/lib/validations';
import { validatePasswordAgainstPolicy } from '@/lib/password-policy';
import { revokeAllUserSessions } from '@/lib/sessions';
import { recordSecurityEvent } from '@/lib/audit';
import { formatActionError, SafeUserError } from '@/lib/error-handler';

/**
 * Update the logged-in user's profile information (name/email).
 * Changing email requires full re-authentication with currentPassword (ASVS 7.5.1).
 */
export async function updateProfile(formData: FormData): Promise<ActionResult<void>> {
    try {
        const authCheck = await requireAuth();
        if (!authCheck.authorized) {
            return { success: false, error: 'Unauthorized' };
        }

        const raw = {
            name: formData.get('name'),
            email: formData.get('email'),
            currentPassword: formData.get('currentPassword') ? String(formData.get('currentPassword')) : undefined,
        };

        const parsed = ProfileUpdateSchema.safeParse(raw);
        if (!parsed.success) {
            return { success: false, error: parsed.error.issues[0]?.message || 'Invalid profile data' };
        }

        const { name, email, currentPassword } = parsed.data;
        const normalizedEmail = email.trim().toLowerCase();

        const currentUser = await prisma.user.findUnique({
            where: { id: authCheck.userId },
            select: { id: true, email: true, password: true, companyId: true, role: true },
        });
        if (!currentUser) {
            return { success: false, error: 'User not found' };
        }

        const isEmailChanging = normalizedEmail !== currentUser.email.toLowerCase();
        if (isEmailChanging) {
            if (!currentPassword) {
                throw new SafeUserError('Current password is required to change your login email.');
            }
            const validPassword = await bcrypt.compare(currentPassword, currentUser.password);
            if (!validPassword) {
                await recordSecurityEvent({
                    event: 'PROFILE_EMAIL_CHANGE_FAILED',
                    outcome: 'FAILURE',
                    companyId: currentUser.companyId,
                    actorId: currentUser.id,
                    actorRole: currentUser.role,
                    reason: 'Incorrect current password during email update',
                });
                throw new SafeUserError('Incorrect current password.');
            }
        }

        const existingUser = await prisma.user.findUnique({ where: { email: normalizedEmail } });
        if (existingUser && existingUser.id !== authCheck.userId) {
            return { success: false, error: 'Email is already in use by another account' };
        }

        await prisma.user.update({
            where: { id: authCheck.userId },
            data: {
                name,
                email: normalizedEmail,
                ...(isEmailChanging ? { tokenVersion: { increment: 1 } } : {}),
            },
        });

        if (isEmailChanging) {
            await revokeAllUserSessions(authCheck.userId, authCheck.sessionId);
            await recordSecurityEvent({
                event: 'PROFILE_EMAIL_CHANGED',
                outcome: 'SUCCESS',
                companyId: currentUser.companyId,
                actorId: currentUser.id,
                actorRole: currentUser.role,
                resourceType: 'User',
                resourceId: currentUser.id,
            });
        }

        return { success: true };
    } catch (error) {
        return formatActionError(error, 'Failed to update profile');
    }
}

/**
 * Update the logged-in user's password (ASVS V6.2 & V7.4.3).
 */
export async function updatePassword(formData: FormData): Promise<ActionResult<void>> {
    try {
        const authCheck = await requireAuth();
        if (!authCheck.authorized) {
            return { success: false, error: 'Unauthorized' };
        }

        const raw = {
            currentPassword: formData.get('currentPassword'),
            newPassword: formData.get('newPassword'),
            revokeOtherSessions: formData.get('revokeOtherSessions') !== 'false',
        };

        const parsed = PasswordChangeSchema.safeParse(raw);
        if (!parsed.success) {
            return { success: false, error: parsed.error.issues[0]?.message || 'Invalid password data' };
        }

        const { currentPassword, newPassword, revokeOtherSessions } = parsed.data;

        const user = await prisma.user.findUnique({
            where: { id: authCheck.userId },
            include: { company: { select: { companyName: true } } },
        });

        if (!user) {
            return { success: false, error: 'User not found' };
        }

        const isValidPassword = await bcrypt.compare(currentPassword, user.password);
        if (!isValidPassword) {
            await recordSecurityEvent({
                event: 'PASSWORD_CHANGE_FAILED',
                outcome: 'FAILURE',
                companyId: user.companyId,
                actorId: user.id,
                actorRole: user.role,
                reason: 'Incorrect current password',
            });
            return { success: false, error: 'Incorrect current password' };
        }

        const isSameAsOld = await bcrypt.compare(newPassword, user.password);
        if (isSameAsOld) {
            return { success: false, error: 'New password must be different from your current password.' };
        }

        const policyCheck = await validatePasswordAgainstPolicy(newPassword, {
            email: user.email,
            name: user.name,
            companyName: user.company?.companyName,
        });
        if (!policyCheck.valid) {
            return { success: false, error: policyCheck.error || 'Password does not meet security requirements.' };
        }

        const hashedPassword = await bcrypt.hash(newPassword, 10);

        await prisma.user.update({
            where: { id: authCheck.userId },
            data: {
                password: hashedPassword,
                tokenVersion: { increment: 1 },
            },
        });

        if (revokeOtherSessions) {
            await revokeAllUserSessions(authCheck.userId);
        }

        await recordSecurityEvent({
            event: 'PASSWORD_CHANGED',
            outcome: 'SUCCESS',
            companyId: user.companyId,
            actorId: user.id,
            actorRole: user.role,
            resourceType: 'User',
            resourceId: user.id,
            metadata: { revokedSessions: revokeOtherSessions },
        });

        return { success: true };
    } catch (error) {
        return formatActionError(error, 'Failed to update password');
    }
}
