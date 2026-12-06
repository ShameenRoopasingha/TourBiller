import { prisma } from '@/lib/prisma';
import { Prisma } from '@prisma/client';
import { hashIpAddress } from '@/lib/crypto-utils';

export interface AuditLogInput {
    companyId: string;
    actorId?: string | null;
    actorRole?: string | null;
    action: string;
    resourceType: string;
    resourceId?: string | null;
    ipAddress?: string | null;
    metadata?: Record<string, unknown>;
}

export interface SecurityEventInput {
    event: string;
    outcome: 'SUCCESS' | 'DENIED' | 'FAILURE' | 'BLOCKED' | 'ERROR';
    severity?: 'INFO' | 'WARN' | 'HIGH';
    companyId?: string | null;
    actorId?: string | null;
    actorRole?: string | null;
    resourceType?: string;
    resourceId?: string | null;
    ipAddress?: string | null;
    reason?: string;
    metadata?: Record<string, unknown>;
}

const SENSITIVE_KEY_PATTERN =
    /pass(word|phrase)?|secret|token|cookie|authorization|otp|backup|licensekey|apikey|signature|hash/i;

/**
 * Escapes control/newline characters to prevent log injection (ASVS 16.4.1).
 */
export function sanitizeLogString(value: unknown, maxLen = 300): string {
    const raw = value === null || value === undefined ? '' : String(value);
    const cleaned = raw
        .replace(/[\r\n\t\x00-\x1f\x7f]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}…` : cleaned;
}

/**
 * Recursively redacts sensitive fields before persisting or emitting logs (ASVS 16.2.5).
 */
export function redactLogMetadata(input: unknown, depth = 0): unknown {
    if (depth > 4) return '[TRUNCATED]';
    if (input === null || input === undefined) return input;
    if (typeof input === 'string') return sanitizeLogString(input, 300);
    if (typeof input === 'number' || typeof input === 'boolean') return input;
    if (Array.isArray(input)) {
        return input.slice(0, 20).map((item) => redactLogMetadata(item, depth + 1));
    }
    if (typeof input === 'object') {
        const result: Record<string, unknown> = {};
        for (const [key, val] of Object.entries(input as Record<string, unknown>)) {
            const safeKey = sanitizeLogString(key, 64);
            if (SENSITIVE_KEY_PATTERN.test(safeKey)) {
                result[safeKey] = '[REDACTED]';
            } else {
                result[safeKey] = redactLogMetadata(val, depth + 1);
            }
        }
        return result;
    }
    return sanitizeLogString(String(input), 120);
}

/**
 * Records an immutable audit trail entry for sensitive admin actions.
 * Swallows secondary telemetry failures so primary transactions never abort on audit log failure.
 */
export async function recordAuditLog(entry: AuditLogInput): Promise<void> {
    try {
        const sanitizedMeta = entry.metadata
            ? (redactLogMetadata(entry.metadata) as Prisma.InputJsonValue)
            : undefined;
        await prisma.auditLog.create({
            data: {
                companyId: entry.companyId,
                actorId: entry.actorId ?? null,
                actorRole: entry.actorRole ?? null,
                action: sanitizeLogString(entry.action, 80),
                resourceType: sanitizeLogString(entry.resourceType, 60),
                resourceId: entry.resourceId ? sanitizeLogString(entry.resourceId, 120) : null,
                ipAddress: entry.ipAddress ? hashIpAddress(entry.ipAddress) : null,
                metadata: sanitizedMeta,
            },
        });
    } catch (error) {
        console.error('[AuditLog] Failed to record audit event:', error instanceof Error ? sanitizeLogString(error.message) : 'Unknown error');
    }
}

/**
 * Structured security event logger compliant with ASVS V16 (UTC timestamps, masked PII/secrets, CRLF injection defense).
 */
export async function recordSecurityEvent(entry: SecurityEventInput): Promise<void> {
    const ipHash = entry.ipAddress ? hashIpAddress(entry.ipAddress) : null;
    const payload = {
        timestamp: new Date().toISOString(),
        channel: 'SECURITY_AUDIT',
        severity: entry.severity || (entry.outcome === 'SUCCESS' ? 'INFO' : 'WARN'),
        event: sanitizeLogString(entry.event, 80),
        outcome: entry.outcome,
        companyId: entry.companyId ? sanitizeLogString(entry.companyId, 64) : null,
        actorId: entry.actorId ? sanitizeLogString(entry.actorId, 64) : null,
        actorRole: entry.actorRole ? sanitizeLogString(entry.actorRole, 32) : null,
        resourceType: entry.resourceType ? sanitizeLogString(entry.resourceType, 60) : null,
        resourceId: entry.resourceId ? sanitizeLogString(entry.resourceId, 120) : null,
        ipHash,
        reason: entry.reason ? sanitizeLogString(entry.reason, 200) : null,
        metadata: entry.metadata ? redactLogMetadata(entry.metadata) : undefined,
    };

    const logLine = JSON.stringify(payload);
    if (payload.severity === 'HIGH' || entry.outcome === 'ERROR') {
        console.error(logLine);
    } else if (entry.outcome !== 'SUCCESS') {
        console.warn(logLine);
    } else {
        console.info(logLine);
    }

    if (entry.companyId) {
        await recordAuditLog({
            companyId: entry.companyId,
            actorId: entry.actorId ?? null,
            actorRole: entry.actorRole ?? null,
            action: payload.event,
            resourceType: payload.resourceType || 'Security',
            resourceId: payload.resourceId,
            ipAddress: entry.ipAddress ?? null,
            metadata: {
                outcome: entry.outcome,
                severity: payload.severity,
                reason: payload.reason,
                ...(typeof payload.metadata === 'object' && payload.metadata !== null
                    ? (payload.metadata as Record<string, unknown>)
                    : {}),
            },
        });
    }
}
