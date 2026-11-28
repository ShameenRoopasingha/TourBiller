import NextAuth from 'next-auth';
import Credentials from 'next-auth/providers/credentials';
import bcrypt from 'bcrypt';
import { prisma } from '@/lib/prisma';
import { checkDistributedRateLimit } from '@/lib/rate-limit';
import { registerOrSwitchWorkstation } from '@/lib/workstations';
import { isAdminOrOwnerRole } from '@/lib/crypto-utils';
import {
    TRUSTED_DEVICE_COOKIE_NAME,
    parseCookieValue,
    verifyMfaChallengeAgainstUser,
    verifyTrustedDeviceToken,
} from '@/lib/mfa';
import { recordAuditLog } from '@/lib/audit';
import { requestCache } from '@/lib/request-cache';

export const { handlers, auth, signIn, signOut } = NextAuth({
    providers: [
        Credentials({
            name: 'credentials',
            credentials: {
                email: { label: 'Email', type: 'email' },
                password: { label: 'Password', type: 'password' },
                totpCode: { label: 'Authenticator Code', type: 'text' },
                deviceId: { label: 'Device ID', type: 'text' },
                deviceLabel: { label: 'Device Label', type: 'text' },
                deactivateWorkstationId: { label: 'Deactivate Workstation ID', type: 'text' },
            },
            async authorize(credentials, request) {
                if (!credentials?.email || !credentials?.password) {
                    return null;
                }

                const cleanEmail = String(credentials.email).trim().toLowerCase();

                // Rate limit: 30 login attempts per email per 15 minutes (supports 10-seat Enterprise offices)
                const { limited } = await checkDistributedRateLimit(
                    `login:${cleanEmail}`,
                    30,
                    15 * 60 * 1000
                );
                if (limited) {
                    throw new Error('Too many login attempts. Please try again later.');
                }

                const user = await prisma.user.findUnique({
                    where: { email: cleanEmail },
                });

                if (!user) return null;

                const passwordMatch = await bcrypt.compare(
                    String(credentials.password),
                    user.password
                );

                if (!passwordMatch) return null;

                const rawDeviceId = credentials.deviceId ? String(credentials.deviceId).trim() : '';
                let consumedBackupHashes: string[] | null = null;
                if (user.mfaEnabled) {
                    const rawTotp = credentials.totpCode ? String(credentials.totpCode).trim() : '';
                    if (!rawTotp) {
                        const trustedCookie = parseCookieValue(
                            request?.headers?.get('cookie'),
                            TRUSTED_DEVICE_COOKIE_NAME
                        );
                        const isTrustedDevice =
                            rawDeviceId.length >= 8 &&
                            verifyTrustedDeviceToken({
                                token: trustedCookie,
                                userId: user.id,
                                deviceId: rawDeviceId,
                                tokenVersion: user.tokenVersion,
                                mfaSecret: user.mfaSecret,
                            });
                        if (!isTrustedDevice) {
                            return null;
                        }
                    } else {
                        const mfaRl = await checkDistributedRateLimit(
                            `mfa-auth:${user.id}`,
                            8,
                            15 * 60 * 1000
                        );
                        if (mfaRl.limited) {
                            throw new Error('Too many authenticator attempts. Please try again later.');
                        }

                        const mfaCheck = verifyMfaChallengeAgainstUser({
                            encryptedSecret: user.mfaSecret,
                            backupHashes: user.mfaBackupCodes || [],
                            code: rawTotp,
                        });
                        if (!mfaCheck.valid) {
                            return null;
                        }
                        if (mfaCheck.usedBackupCode) {
                            consumedBackupHashes = mfaCheck.remainingHashes;
                        }
                    }
                }

                const rawDeviceLabel = credentials.deviceLabel
                    ? String(credentials.deviceLabel).trim()
                    : 'Workstation Browser';
                const rawDeactivateId = credentials.deactivateWorkstationId
                    ? String(credentials.deactivateWorkstationId).trim()
                    : undefined;

                if (isAdminOrOwnerRole(user.role)) {
                    if (!rawDeviceId || rawDeviceId.length < 8) {
                        return null;
                    }
                    const seatCheck = await registerOrSwitchWorkstation({
                        companyId: user.companyId,
                        userId: user.id,
                        role: user.role,
                        deviceId: rawDeviceId,
                        deviceLabel: rawDeviceLabel,
                        deactivateWorkstationId: rawDeactivateId,
                    });
                    if (!seatCheck.allowed) {
                        return null;
                    }
                }

                if (consumedBackupHashes !== null) {
                    await prisma.user.update({
                        where: { id: user.id },
                        data: { mfaBackupCodes: consumedBackupHashes },
                    });
                    await recordAuditLog({
                        companyId: user.companyId,
                        actorId: user.id,
                        actorRole: user.role,
                        action: 'MFA_BACKUP_CODE_USED',
                        resourceType: 'User',
                        resourceId: user.id,
                        metadata: { remainingBackupCodes: consumedBackupHashes.length },
                    });
                }

                return {
                    id: user.id,
                    name: user.name,
                    email: user.email,
                    role: user.role,
                    companyId: user.companyId,
                    deviceId: rawDeviceId || undefined,
                    tokenVersion: user.tokenVersion ?? 0,
                };
            },
        }),
    ],
    trustHost: true,
    session: {
        strategy: 'jwt',
        maxAge: 7 * 24 * 60 * 60, // 7 days (reduced from 30 for security)
    },
    callbacks: {
        async jwt({ token, user, trigger, session }) {
            if (user) {
                const authUser = user as {
                    role?: string;
                    companyId?: string;
                    deviceId?: string;
                    tokenVersion?: number;
                };
                token.role = authUser.role;
                token.id = user.id;
                token.companyId = authUser.companyId;
                token.deviceId = authUser.deviceId;
                token.tokenVersion = typeof authUser.tokenVersion === 'number' ? authUser.tokenVersion : 0;
                token.revoked = false;
                token.name = user.name;
                token.email = user.email;
            } else if (typeof token.id === 'string' && typeof token.companyId === 'string' && !token.revoked) {
                const tokenDeviceId =
                    typeof token.deviceId === 'string' ? token.deviceId.trim() : '';
                const shouldSpeculativelyCheckWorkstation =
                    isAdminOrOwnerRole(String(token.role || '')) && tokenDeviceId.length > 0;

                const [dbUser, initialWorkstation] = await Promise.all([
                    prisma.user.findUnique({
                        where: { id: token.id },
                        select: { tokenVersion: true, role: true, companyId: true },
                    }),
                    shouldSpeculativelyCheckWorkstation
                        ? prisma.activeWorkstation.findUnique({
                              where: {
                                  companyId_deviceId: {
                                      companyId: token.companyId,
                                      deviceId: tokenDeviceId,
                                  },
                              },
                              select: { status: true },
                          })
                        : Promise.resolve(undefined),
                ]);

                const tokenVersionMismatch =
                    typeof token.tokenVersion === 'number' &&
                    dbUser !== null &&
                    dbUser.tokenVersion !== token.tokenVersion;

                if (!dbUser || tokenVersionMismatch) {
                    token.revoked = true;
                    delete token.id;
                    delete token.companyId;
                    delete token.role;
                    delete token.deviceId;
                    delete token.tokenVersion;
                    return token;
                }

                token.role = dbUser.role;
                token.companyId = dbUser.companyId;

                if (isAdminOrOwnerRole(dbUser.role) && tokenDeviceId.length > 0) {
                    const needsRequery =
                        initialWorkstation === undefined ||
                        dbUser.companyId !== String(token.companyId);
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
                        token.revoked = true;
                        delete token.id;
                        delete token.companyId;
                        delete token.role;
                        delete token.deviceId;
                        delete token.tokenVersion;
                        return token;
                    }
                }
            }
            if (trigger === "update" && session && !token.revoked) {
                if (session.name) token.name = session.name;
                if (session.email) token.email = session.email;
            }
            return token;
        },
        async session({ session, token }) {
            if (token.revoked || !token.id || !token.companyId) {
                if (session.user) {
                    const sessionUser = session.user as {
                        role?: string;
                        id?: string;
                        companyId?: string;
                        deviceId?: string;
                        tokenVersion?: number;
                    };
                    sessionUser.id = undefined;
                    sessionUser.companyId = undefined;
                    sessionUser.role = undefined;
                    sessionUser.deviceId = undefined;
                    sessionUser.tokenVersion = undefined;
                    session.user.name = '';
                    session.user.email = '';
                }
                return session;
            }

            if (session.user) {
                const sessionUser = session.user as {
                    role?: string;
                    id?: string;
                    companyId?: string;
                    deviceId?: string;
                    tokenVersion?: number;
                };
                sessionUser.role = token.role as string;
                sessionUser.id = token.id as string;
                sessionUser.companyId = token.companyId as string;
                sessionUser.deviceId = token.deviceId as string | undefined;
                sessionUser.tokenVersion = typeof token.tokenVersion === 'number' ? token.tokenVersion : undefined;
                if (token.name) session.user.name = token.name as string;
                if (token.email) session.user.email = token.email as string;
            }
            return session;
        },
    },
    pages: {
        signIn: '/login',
    },
});

export const cachedAuth = requestCache(() => auth());
