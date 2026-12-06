import { auth } from '@/lib/auth';
import { verifyDriverAccessToken } from '@/lib/jwt';
import { prisma } from '@/lib/prisma';
import { getClientIp } from '@/lib/crypto-utils';
import { recordSecurityEvent } from '@/lib/audit';
import { validateAndTouchUserSession } from '@/lib/sessions';

export {
    timingSafeEqualStrings,
    hashOpaqueToken,
    verifyBitgardSyncSignature,
    signBitgardSyncPayload,
    verifyCronSecret,
    isAdminOrOwnerRole,
    escapeCsvCell,
    escapeHtml,
    stripHeaderCrLf,
    buildSafeContentDisposition,
    getClientIp,
    hashIpAddress,
    isAllowedSourceIp,
} from '@/lib/crypto-utils';

export type ApiCallerResult =
    | {
          authenticated: true;
          userId: string;
          companyId: string;
          role: string;
          sessionId?: string;
      }
    | {
          authenticated: false;
          status: 401 | 403;
          error: string;
      };

/**
 * Authenticates an API caller via either a Bearer HS256 JWT (Mobile App)
 * or a NextAuth session cookie (Web Portal).
 * Enforces algorithm allowlisting (HS256), issuer/audience/typ claims, tokenVersion revocation,
 * and server-side UserSession idle/absolute/revocation checks (ASVS V7, V8, V9, V16).
 */
export async function authenticateBearerOrSession(
    req: Request,
    allowedRoles?: string[]
): Promise<ApiCallerResult> {
    let resolved: { userId: string; companyId: string; role: string; sessionId?: string } | null = null;
    const ipAddress = getClientIp(req);

    const authHeader = req.headers.get('authorization');
    if (authHeader && authHeader.startsWith('Bearer ')) {
        const token = authHeader.slice('Bearer '.length).trim();
        if (token) {
            const decoded = verifyDriverAccessToken(token);
            if (decoded) {
                const dbUser = await prisma.user.findUnique({
                    where: { id: decoded.id },
                    select: { tokenVersion: true, companyId: true, role: true },
                });
                if (
                    !dbUser ||
                    dbUser.tokenVersion !== decoded.tokenVersion ||
                    dbUser.companyId !== decoded.companyId ||
                    dbUser.role !== decoded.role
                ) {
                    await recordSecurityEvent({
                        event: 'AUTH_TOKEN_REVOKED_OR_MISMATCH',
                        outcome: 'DENIED',
                        companyId: dbUser?.companyId ?? null,
                        actorId: decoded.id,
                        ipAddress,
                        reason: 'Bearer token version, role, or company mismatch',
                    });
                    return { authenticated: false, status: 401, error: 'Token revoked or expired' };
                }

                if (decoded.jti) {
                    const sessionCheck = await validateAndTouchUserSession({
                        tokenId: decoded.jti,
                        userId: decoded.id,
                        clientType: 'MOBILE',
                    });
                    if (!sessionCheck.valid) {
                        await recordSecurityEvent({
                            event: 'AUTH_SESSION_EXPIRED_OR_REVOKED',
                            outcome: 'DENIED',
                            companyId: dbUser.companyId,
                            actorId: decoded.id,
                            actorRole: dbUser.role,
                            ipAddress,
                            reason: sessionCheck.reason,
                        });
                        return { authenticated: false, status: 401, error: 'Session expired or revoked' };
                    }
                }

                resolved = {
                    userId: decoded.id,
                    companyId: dbUser.companyId,
                    role: dbUser.role,
                    sessionId: decoded.jti,
                };
            }
        }
    }

    if (!resolved) {
        try {
            const session = await auth();
            const user = session?.user as
                | {
                      id?: string;
                      companyId?: string;
                      role?: string;
                      tokenVersion?: number;
                      sessionId?: string;
                  }
                | undefined;
            if (user?.id && user?.companyId && user?.role) {
                const dbUser = await prisma.user.findUnique({
                    where: { id: user.id },
                    select: { tokenVersion: true, companyId: true, role: true },
                });
                if (
                    !dbUser ||
                    (typeof user.tokenVersion === 'number' && dbUser.tokenVersion !== user.tokenVersion)
                ) {
                    return { authenticated: false, status: 401, error: 'Session revoked or expired' };
                }

                if (user.sessionId) {
                    const sessionCheck = await validateAndTouchUserSession({
                        tokenId: user.sessionId,
                        userId: user.id,
                        clientType: 'WEB',
                    });
                    if (!sessionCheck.valid) {
                        return { authenticated: false, status: 401, error: 'Session expired or revoked' };
                    }
                }

                resolved = {
                    userId: user.id,
                    companyId: dbUser.companyId,
                    role: dbUser.role,
                    sessionId: user.sessionId,
                };
            }
        } catch {
            // Session resolution failed
        }
    }

    if (!resolved) {
        return { authenticated: false, status: 401, error: 'Unauthorized' };
    }

    if (allowedRoles && !allowedRoles.includes(resolved.role)) {
        await recordSecurityEvent({
            event: 'AUTHZ_DENIED',
            outcome: 'DENIED',
            companyId: resolved.companyId,
            actorId: resolved.userId,
            actorRole: resolved.role,
            ipAddress,
            reason: `Required roles: ${allowedRoles.join(',')}`,
        });
        return {
            authenticated: false,
            status: 403,
            error: 'Forbidden: Insufficient permissions',
        };
    }

    return {
        authenticated: true,
        ...resolved,
    };
}
