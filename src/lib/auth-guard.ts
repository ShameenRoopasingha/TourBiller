'use server';

import { auth } from '@/lib/auth';
import { prisma } from '@/lib/prisma';
import { isAdminOrOwnerRole } from '@/lib/crypto-utils';
import { requestCache } from '@/lib/request-cache';

const getRequestAuth = requestCache(() => auth());

type AuthGuardResult =
    | {
          authorized: true;
          userId: string;
          role: string;
          companyId: string;
      }
    | {
          authorized: false;
          error: string;
      };

type SessionUserClaims = {
    email?: string;
    id?: string;
    role?: string;
    companyId?: string;
    deviceId?: string;
    tokenVersion?: number;
};

const resolveVerifiedSessionUser = requestCache(async (): Promise<AuthGuardResult> => {
    const session = await getRequestAuth();
    const user = session?.user as SessionUserClaims | undefined;

    if (!user?.email || !user?.id || !user?.companyId) {
        return { authorized: false, error: 'Not authenticated' };
    }

    const tokenDeviceId = typeof user.deviceId === 'string' ? user.deviceId.trim() : '';
    const speculativeWorkstationCheck =
        isAdminOrOwnerRole(String(user.role || '')) && tokenDeviceId.length > 0;

    const [dbUser, initialWorkstation] = await Promise.all([
        prisma.user.findUnique({
            where: { id: user.id },
            select: { role: true, companyId: true, tokenVersion: true },
        }),
        speculativeWorkstationCheck
            ? prisma.activeWorkstation.findUnique({
                  where: {
                      companyId_deviceId: {
                          companyId: user.companyId,
                          deviceId: tokenDeviceId,
                      },
                  },
                  select: { status: true },
              })
            : Promise.resolve(undefined),
    ]);

    if (!dbUser) {
        return { authorized: false, error: 'Not authenticated' };
    }

    if (typeof user.tokenVersion === 'number' && dbUser.tokenVersion !== user.tokenVersion) {
        return { authorized: false, error: 'Session revoked. Please sign in again.' };
    }

    if (isAdminOrOwnerRole(dbUser.role) && tokenDeviceId.length > 0) {
        const needsRequery =
            initialWorkstation === undefined || dbUser.companyId !== user.companyId;
        const workstation = needsRequery
            ? await prisma.activeWorkstation.findUnique({
                  where: {
                      companyId_deviceId: {
                          companyId: dbUser.companyId,
                          deviceId: tokenDeviceId,
                      },
                  },
                  select: { status: true },
              })
            : initialWorkstation;

        if (!workstation || workstation.status !== 'ACTIVE') {
            return { authorized: false, error: 'Workstation revoked. Please sign in again.' };
        }
    }

    return {
        authorized: true,
        userId: user.id,
        role: dbUser.role,
        companyId: dbUser.companyId,
    };
});

/**
 * Check if the current user is an authenticated admin or workspace owner.
 * Use this in any server action that requires admin privileges.
 */
export async function requireAdmin(): Promise<AuthGuardResult> {
    const verified = await resolveVerifiedSessionUser();
    if (!verified.authorized) {
        return verified;
    }

    if (!isAdminOrOwnerRole(verified.role)) {
        return { authorized: false, error: 'Unauthorized: Admin access required' };
    }

    return verified;
}

/**
 * Check if the current user is authenticated (any role) with an active, non-revoked session.
 * Use this in server actions that any logged-in user can access.
 */
export async function requireAuth(): Promise<AuthGuardResult> {
    return resolveVerifiedSessionUser();
}
