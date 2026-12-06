import jwt from 'jsonwebtoken';

export const VIGIL_JWT_ISSUER = 'vigil-platform';
export const VIGIL_JWT_AUDIENCE = 'vigil-driver-app';
export const VIGIL_JWT_ALGORITHM = 'HS256' as const;

export interface DriverJwtClaims {
    id: string;
    companyId: string;
    role: string;
    tokenVersion: number;
    jti?: string;
    typ: 'access';
}

/**
 * Centralized JWT secret management for driver authentication.
 * Fails closed if secret is unset or uses insecure placeholder values in production.
 */
export function getJwtSecret(): string {
    const secret = (process.env.NEXTAUTH_SECRET || process.env.AUTH_SECRET || '').trim();
    const isPlaceholder = /replace-with|generate-a-secure|development-fallback|changeme/i.test(secret);
    if (!secret || (process.env.NODE_ENV === 'production' && (secret.length < 32 || isPlaceholder))) {
        if (process.env.NODE_ENV === 'production') {
            throw new Error(
                'SECURITY CRITICAL ERROR: NEXTAUTH_SECRET or AUTH_SECRET must be >= 32 chars in production.'
            );
        }
        return 'dev-only-test-jwt-secret-key-at-least-32-chars';
    }
    return secret;
}

/**
 * Signs a self-contained HS256 access token with explicit issuer, audience, and type claims (ASVS V9.1/V9.2).
 */
export function signDriverAccessToken(params: {
    id: string;
    companyId: string;
    role: string;
    tokenVersion: number;
    sessionId: string;
}): string {
    return jwt.sign(
        {
            id: params.id,
            companyId: params.companyId,
            role: params.role,
            tokenVersion: params.tokenVersion,
            typ: 'access',
        },
        getJwtSecret(),
        {
            algorithm: VIGIL_JWT_ALGORITHM,
            issuer: VIGIL_JWT_ISSUER,
            audience: VIGIL_JWT_AUDIENCE,
            jwtid: params.sessionId,
            expiresIn: '7d',
        }
    );
}

/**
 * Verifies HS256 signature, issuer, audience, token type, and numeric tokenVersion (ASVS V9.1/V9.2).
 */
export function verifyDriverAccessToken(token: string): (DriverJwtClaims & jwt.JwtPayload) | null {
    try {
        const decoded = jwt.verify(token, getJwtSecret(), {
            algorithms: [VIGIL_JWT_ALGORITHM],
            issuer: VIGIL_JWT_ISSUER,
            audience: VIGIL_JWT_AUDIENCE,
        }) as jwt.JwtPayload & Partial<DriverJwtClaims>;

        if (
            !decoded ||
            typeof decoded.id !== 'string' ||
            typeof decoded.companyId !== 'string' ||
            typeof decoded.role !== 'string' ||
            typeof decoded.tokenVersion !== 'number' ||
            decoded.typ !== 'access'
        ) {
            return null;
        }
        return decoded as DriverJwtClaims & jwt.JwtPayload;
    } catch {
        return null;
    }
}
