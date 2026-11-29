export function buildCspHeader(
    nonce: string,
    isProd: boolean = process.env.NODE_ENV === 'production'
): string {
    return [
        "default-src 'self'",
        isProd
            ? `script-src 'self' 'nonce-${nonce}' 'strict-dynamic' https:`
            : `script-src 'self' 'nonce-${nonce}' 'unsafe-inline' 'unsafe-eval' https:`,
        "style-src 'self' 'unsafe-inline' https:",
        "img-src 'self' data: blob: https:",
        "font-src 'self' data: https:",
        "connect-src 'self' https: ws: wss:",
        "object-src 'none'",
        "frame-ancestors 'self'",
        "base-uri 'self'",
        "form-action 'self'",
        ...(isProd ? ['upgrade-insecure-requests'] : []),
    ].join('; ');
}
