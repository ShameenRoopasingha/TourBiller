import { prisma } from '@/lib/prisma';

const EXPO_PUSH_ENDPOINT = 'https://exp.host/--/api/v2/push/send';

export function isValidExpoPushToken(token: unknown): token is string {
    if (typeof token !== 'string') return false;
    const trimmed = token.trim();
    return (
        trimmed.length >= 20 &&
        trimmed.length <= 256 &&
        (trimmed.startsWith('ExponentPushToken[') || trimmed.startsWith('ExpoPushToken[')) &&
        trimmed.endsWith(']')
    );
}

export async function sendExpoPushNotification(params: {
    to: string;
    title: string;
    body: string;
    data?: Record<string, unknown>;
    priority?: 'default' | 'normal' | 'high';
}): Promise<{ sent: boolean; error?: string }> {
    if (!isValidExpoPushToken(params.to)) {
        return { sent: false, error: 'Invalid Expo push token format' };
    }

    try {
        const res = await fetch(EXPO_PUSH_ENDPOINT, {
            method: 'POST',
            redirect: 'manual',
            headers: {
                Accept: 'application/json',
                'Accept-Encoding': 'gzip, deflate',
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                to: params.to.trim(),
                sound: 'default',
                title: params.title,
                body: params.body,
                data: params.data || {},
                priority: params.priority || 'high',
                channelId: 'vigil-dispatch',
            }),
            signal: AbortSignal.timeout(6000),
        });

        if (!res.ok) {
            return { sent: false, error: `Expo Push HTTP ${res.status}` };
        }
        return { sent: true };
    } catch (err) {
        console.warn('[Push] Failed to dispatch Expo push notification:', err);
        return {
            sent: false,
            error: err instanceof Error ? err.message : 'Expo Push request failed',
        };
    }
}

export async function notifyDriverById(
    driverId: string | null | undefined,
    params: {
        title: string;
        body: string;
        data?: Record<string, unknown>;
    }
): Promise<{ sent: boolean; error?: string }> {
    if (!driverId) return { sent: false, error: 'No driverId provided' };

    try {
        const driver = await prisma.user.findUnique({
            where: { id: driverId },
            select: { expoPushToken: true, role: true },
        });

        if (!driver || driver.role !== 'DRIVER' || !driver.expoPushToken) {
            return { sent: false, error: 'Driver has no registered push token' };
        }

        return await sendExpoPushNotification({
            to: driver.expoPushToken,
            title: params.title,
            body: params.body,
            data: params.data,
        });
    } catch (err) {
        console.warn('[Push] notifyDriverById failed:', err);
        return { sent: false, error: 'Lookup failed' };
    }
}
