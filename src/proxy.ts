import { auth } from '@/lib/auth';
import { NextResponse } from 'next/server';
import { buildCspHeader } from '@/lib/csp';
import { isAdminOrOwnerRole } from '@/lib/security';

// Routes that drivers are NOT allowed to access
const ADMIN_ONLY_ROUTES = [
    '/vehicles',
    '/customers',
    '/tour-schedules',
    '/quotations',
    '/users',
    '/settlements',
    '/bookings',
    '/calendar',
    '/reports',
    '/live-tracking',
    '/debug-tour-schedules',
    '/api/customers',
    '/api/quotations',
    '/api/bookings',
    '/api/tour-schedules',
    '/api/email/send',
    '/api/vehicles',
    '/api/users',
    '/api/settlements',
    '/api/alerts',
    '/api/drivers',
    '/api/fleet',
    '/api/bills',
    '/api/company',
    '/api/vehicle-expenses',
    '/api/dashboard',
];

function forwardWithCsp(req: Request, requestHeaders: Headers, cspHeader: string): NextResponse {
    const res = NextResponse.next({
        request: { headers: requestHeaders },
    });
    res.headers.set('Content-Security-Policy', cspHeader);
    res.headers.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    return res;
}

export default auth((req) => {
    const { pathname } = req.nextUrl;

    // ASVS 4.1.1 / XST defense: reject HTTP TRACE method
    if (req.method === 'TRACE') {
        return new NextResponse(null, {
            status: 405,
            headers: {
                Allow: 'GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS',
                'Cache-Control': 'no-store',
            },
        });
    }

    // ASVS 13.4: block debug & example routes in production
    if (
        process.env.NODE_ENV === 'production' &&
        (pathname.startsWith('/sentry-example') ||
            pathname.startsWith('/api/sentry-example') ||
            pathname === '/debug-tour-schedules' ||
            pathname.startsWith('/debug-tour-schedules/'))
    ) {
        return NextResponse.json(
            { error: 'Not found' },
            { status: 404, headers: { 'Cache-Control': 'no-store' } }
        );
    }

    const nonceBytes = new Uint8Array(16);
    crypto.getRandomValues(nonceBytes);
    const nonce = btoa(String.fromCharCode(...nonceBytes));
    const cspHeader = buildCspHeader(nonce);
    const requestHeaders = new Headers(req.headers);
    requestHeaders.set('x-nonce', nonce);
    requestHeaders.set('Content-Security-Policy', cspHeader);

    // Allow public routes
    if (
        pathname === '/robots.txt' ||
        pathname.startsWith('/login') ||
        pathname.startsWith('/forgot-password') ||
        pathname.startsWith('/reset-password') ||
        pathname.startsWith('/subscription-required') ||
        pathname.startsWith('/privacy') ||
        pathname.startsWith('/terms') ||
        pathname.startsWith('/track/') ||
        pathname.startsWith('/api/track/') ||
        pathname.startsWith('/api/auth') ||
        pathname.startsWith('/api/keepalive') ||
        pathname.startsWith('/api/bitgard/subscription-sync') ||
        pathname.startsWith('/api/bitgard/onboarding-token') ||
        pathname.startsWith('/api/bitgard/live-users') ||
        pathname.startsWith('/api/cron') || // Vercel Cron uses Bearer token auth
        pathname.startsWith('/api/v1/health') || // Health check & load telemetry
        pathname.startsWith('/api/health') || // Base health check
        pathname.startsWith('/api/driver') // Mobile API routes use Bearer token auth, not cookies
    ) {
        return forwardWithCsp(req, requestHeaders, cspHeader);
    }

    const sessionUser = req.auth?.user as { id?: string; companyId?: string; role?: string } | undefined;

    // If not authenticated or session was revoked/invalidated, reject cleanly
    if (!req.auth || !sessionUser?.id || !sessionUser?.companyId) {
        if (pathname.startsWith('/api/')) {
            const unauthJson = NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
            unauthJson.headers.set('Content-Security-Policy', cspHeader);
            unauthJson.headers.set('Cache-Control', 'no-store');
            return unauthJson;
        }
        const safeCallbackUrl =
            pathname.startsWith('/') && !pathname.startsWith('//') && !pathname.includes('://')
                ? pathname
                : '/';
        const appOrigin = process.env.NEXT_PUBLIC_APP_URL?.trim();
        const baseForRedirect =
            appOrigin && (appOrigin.startsWith('https://') || appOrigin.startsWith('http://'))
                ? appOrigin
                : req.url;
        const loginUrl = new URL('/login', baseForRedirect);
        if (req.headers.get('x-forwarded-proto') === 'https') {
            loginUrl.protocol = 'https:';
        }
        loginUrl.searchParams.set('callbackUrl', safeCallbackUrl);
        const redirectRes = NextResponse.redirect(loginUrl);
        redirectRes.headers.set('Content-Security-Policy', cspHeader);
        redirectRes.headers.set('Cache-Control', 'no-store');
        return redirectRes;
    }

    const role = sessionUser.role;

    // Default-deny non-admin/non-owner roles from admin-only routes
    if (!isAdminOrOwnerRole(role)) {
        const isAdminRoute = ADMIN_ONLY_ROUTES.some(
            (route) => pathname === route || pathname.startsWith(`${route}/`)
        );
        const isBlockedBillRoute =
            pathname === '/bills' ||
            pathname === '/bills/new' ||
            /^\/bills\/[^/]+\/edit$/.test(pathname);

        if (isAdminRoute || isBlockedBillRoute) {
            if (pathname.startsWith('/api/')) {
                const forbiddenJson = NextResponse.json(
                    { success: false, error: 'Forbidden: Admin access required' },
                    { status: 403 }
                );
                forbiddenJson.headers.set('Content-Security-Policy', cspHeader);
                forbiddenJson.headers.set('Cache-Control', 'no-store');
                return forbiddenJson;
            }
            const homeRedirect = NextResponse.redirect(new URL('/', req.url));
            homeRedirect.headers.set('Content-Security-Policy', cspHeader);
            homeRedirect.headers.set('Cache-Control', 'no-store');
            return homeRedirect;
        }
    }

    return forwardWithCsp(req, requestHeaders, cspHeader);
});

export const config = {
    matcher: [
        // Match all routes except static files, robots.txt, and _next
        '/((?!_next/static|_next/image|favicon.ico|robots.txt|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)',
    ],
};
