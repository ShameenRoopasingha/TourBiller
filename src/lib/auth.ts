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
import { recordAuditLog, recordSecurityEvent } from '@/lib/audit';
import { requestCache } from '@/lib/request-cache';
import { getClientIp } from '@/lib/crypto-utils';
import {
    WEB_ABSOLUTE_LIFETIME_MS,
    createUserSession,
    revokeUserSessionByTokenId,
    validateAndTouchUserSession,
} from '@/lib/sessions';

const DUMMY_BCRYPT_HASH = '$2b$10$CwTycUXWue0Thq9StjUM0uJ8u3i4bM2nK1h3v2r1W8kO5Q7X1qQ2u';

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
                const clientIp = request ? getClientIp(request) : 'unknown-ip';

                // Per-IP & per-email distributed rate limiting against credential stuffing/spraying (ASVS 2.4.1, 6.3.1)
                const [ipRl, emailRl] = await Promise.all([
                    checkDistributedRateLimit(`login-ip:${clientIp}`, 60, 15 * 60 * 1000),
                    checkDistributedRateLimit(`login:${cleanEmail}`, 30, 15 * 60 * 1000),
                ]);
                if (ipRl.limited || emailRl.limited) {
                    await recordSecurityEvent({
                        event: 'AUTH_LOGIN_RATE_LIMITED',
                        outcome: 'BLOCKED',
                        ipAddress: clientIp,
                        reason: 'Login rate limit exceeded',
                    });
                    throw new Error('Too many login attempts. Please try again later.');
                }

                const user = await prisma.user.findUnique({
                    where: { email: cleanEmail },
                });

                if (!user) {
                    await bcrypt.compare(String(credentials.password), DUMMY_BCRYPT_HASH);
                    await recordSecurityEvent({
                        event: 'AUTH_LOGIN_FAILED',
                        outcome: 'FAILURE',
                        ipAddress: clientIp,
                        reason: 'Invalid credentials',
                    });
                    return null;
                }

                const passwordMatch = await bcrypt.compare(
                    String(credentials.password),
                    user.password
                );

                if (!passwordMatch) {
                    await recordSecurityEvent({
                        event: 'AUTH_LOGIN_FAILED',
                        outcome: 'FAILURE',
                        companyId: user.companyId,
                        actorId: user.id,
                        actorRole: user.role,
                        ipAddress: clientIp,
                        reason: 'Invalid password',
                    });
                    return null;
                }

                const rawDeviceId = credentials.deviceId ? String(credentials.deviceId).trim() : '';
                let consumedBackupHashes: string[] | null = null;
                let matchedTotpStep: number | null = null;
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
                            await recordSecurityEvent({
                                event: 'AUTH_MFA_REQUIRED_BLOCKED',
                                outcome: 'DENIED',
                                companyId: user.companyId,
                                actorId: user.id,
                                actorRole: user.role,
                                ipAddress: clientIp,
                                reason: 'Missing MFA code or trusted device',
                            });
                            return null;
                        }
                    } else {
                        const mfaRl = await checkDistributedRateLimit(
                            `mfa-auth:${user.id}`,
                            8,
                            15 * 60 * 1000
                        );
                        if (mfaRl.limited) {
                            await recordSecurityEvent({
                                event: 'AUTH_MFA_RATE_LIMITED',
                                outcome: 'BLOCKED',
                                companyId: user.companyId,
                                actorId: user.id,
                                actorRole: user.role,
                                ipAddress: clientIp,
                                reason: 'MFA verification rate limit exceeded',
                            });
                            throw new Error('Too many authenticator attempts. Please try again later.');
                        }

                        const mfaCheck = verifyMfaChallengeAgainstUser({
                            encryptedSecret: user.mfaSecret,
                            backupHashes: user.mfaBackupCodes || [],
                            code: rawTotp,
                            lastTotpStep: user.lastTotpStep,
                        });
                        if (!mfaCheck.valid) {
                            await recordSecurityEvent({
                                event: 'AUTH_MFA_FAILED',
                                outcome: 'FAILURE',
                                companyId: user.companyId,
                                actorId: user.id,
                                actorRole: user.role,
                                ipAddress: clientIp,
                                reason: 'Invalid or replayed TOTP/backup code',
                            });
                            return null;
                        }
                        if (mfaCheck.usedBackupCode) {
                            consumedBackupHashes = mfaCheck.remainingHashes;
                        }
                        if (typeof mfaCheck.matchedTotpStep === 'number') {
                            matchedTotpStep = mfaCheck.matchedTotpStep;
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

                if (consumedBackupHashes !== null || matchedTotpStep !== null) {
                    await prisma.user.update({
                        where: { id: user.id },
                        data: {
                            ...(consumedBackupHashes !== null ? { mfaBackupCodes: consumedBackupHashes } : {}),
                            ...(matchedTotpStep !== null ? { lastTotpStep: matchedTotpStep } : {}),
                        },
                    });
                    if (consumedBackupHashes !== null) {
                        await recordAuditLog({
                            companyId: user.companyId,
                            actorId: user.id,
                            actorRole: user.role,
                            action: 'MFA_BACKUP_CODE_USED',
                            resourceType: 'User',
                            resourceId: user.id,
                            ipAddress: clientIp,
                            metadata: { remainingBackupCodes: consumedBackupHashes.length },
                        });
                    }
                }

                const createdSession = await createUserSession({
                    userId: user.id,
                    companyId: user.companyId,
                    clientType: 'WEB',
                    deviceLabel: rawDeviceLabel,
                    ipAddress: clientIp,
                });

                await recordSecurityEvent({
                    event: 'AUTH_LOGIN_SUCCESS',
                    outcome: 'SUCCESS',
                    companyId: user.companyId,
                    actorId: user.id,
                    actorRole: user.role,
                    ipAddress: clientIp,
                    metadata: { mfaEnabled: user.mfaEnabled, clientType: 'WEB' },
                });

                return {
                    id: user.id,
                    name: user.name,
                    email: user.email,
                    role: user.role,
                    companyId: user.companyId,
                    deviceId: rawDeviceId || undefined,
                    tokenVersion: user.tokenVersion ?? 0,
                    sessionId: createdSession.tokenId,
                };
            },
        }),
    ],
    trustHost: true,
    session: {
        strategy: 'jwt',
        maxAge: Math.floor(WEB_ABSOLUTE_LIFETIME_MS / 1000), // 24 hours absolute max session lifetime (ASVS 7.3.2)
    },
    events: {
        async signOut(message) {
            if ('token' in message && message.token?.sessionId) {
                await revokeUserSessionByTokenId(String(message.token.sessionId));
            }
        },
    },
    callbacks: {
        async jwt({ token, user, trigger, session }) {
            if (user) {
                const authUser = user as {
                    role?: string;
                    companyId?: string;
                    deviceId?: string;
                    tokenVersion?: number;
                    sessionId?: string;
                };
                token.role = authUser.role;
                token.id = user.id;
                token.companyId = authUser.companyId;
                token.deviceId = authUser.deviceId;
                token.tokenVersion = typeof authUser.tokenVersion === 'number' ? authUser.tokenVersion : 0;
                token.sessionId = authUser.sessionId;
                token.revoked = false;
                token.name = user.name;
                token.email = user.email;
            } else if (typeof token.id === 'string' && typeof token.companyId === 'string' && !token.revoked) {
                const tokenDeviceId =
                    typeof token.deviceId === 'string' ? token.deviceId.trim() : '';
                const shouldSpeculativelyCheckWorkstation =
                    isAdminOrOwnerRole(String(token.role || '')) && tokenDeviceId.length > 0;

                const [dbUser, initialWorkstation, sessionStatus] = await Promise.all([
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
                    typeof token.sessionId === 'string' && token.sessionId.length > 0
                        ? validateAndTouchUserSession({
                              tokenId: token.sessionId,
                              userId: token.id,
                              clientType: 'WEB',
                          })
                        : Promise.resolve({ valid: true } as const),
                ]);

                const tokenVersionMismatch =
                    typeof token.tokenVersion === 'number' &&
                    dbUser !== null &&
                    dbUser.tokenVersion !== token.tokenVersion;

                if (!dbUser || tokenVersionMismatch || !sessionStatus.valid) {
                    token.revoked = true;
                    delete token.id;
                    delete token.companyId;
                    delete token.role;
                    delete token.deviceId;
                    delete token.tokenVersion;
                    delete token.sessionId;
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
                        delete token.sessionId;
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
                        sessionId?: string;
                    };
                    sessionUser.id = undefined;
                    sessionUser.companyId = undefined;
                    sessionUser.role = undefined;
                    sessionUser.deviceId = undefined;
                    sessionUser.tokenVersion = undefined;
                    sessionUser.sessionId = undefined;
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
                    sessionId?: string;
                };
                sessionUser.role = token.role as string;
                sessionUser.id = token.id as string;
                sessionUser.companyId = token.companyId as string;
                sessionUser.deviceId = token.deviceId as string | undefined;
                sessionUser.tokenVersion = typeof token.tokenVersion === 'number' ? token.tokenVersion : undefined;
                sessionUser.sessionId = typeof token.sessionId === 'string' ? token.sessionId : undefined;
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
