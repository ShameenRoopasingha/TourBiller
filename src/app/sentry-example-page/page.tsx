import { notFound } from 'next/navigation';

export const dynamic = 'force-dynamic';

export default function SentryExamplePage() {
    if (process.env.NODE_ENV === 'production') {
        notFound();
    }
    return (
        <div className="p-8 text-sm text-muted-foreground">
            Sentry example diagnostics route is only enabled in development environments.
        </div>
    );
}
