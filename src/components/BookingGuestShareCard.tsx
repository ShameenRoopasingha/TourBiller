'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Share2, Copy, Trash2, Loader2, ExternalLink, Link as LinkIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { notify } from '@/lib/notifications';
import { formatAppDateTime } from '@/lib/date-utils';

interface BookingGuestShareCardProps {
    bookingId: string;
    customerName: string;
    bookingStatus: string;
    initialEnabled?: boolean;
    initialExpiresAt?: Date | string | null;
    isAdmin?: boolean;
}

export function BookingGuestShareCard({
    bookingId,
    customerName,
    bookingStatus,
    initialEnabled = false,
    initialExpiresAt = null,
    isAdmin = true,
}: BookingGuestShareCardProps) {
    const router = useRouter();
    const [enabled, setEnabled] = useState(initialEnabled);
    const [expiresAt, setExpiresAt] = useState<string | null>(
        initialExpiresAt ? new Date(initialExpiresAt).toISOString() : null
    );
    const [shareUrl, setShareUrl] = useState<string | null>(null);
    const [expiryHours, setExpiryHours] = useState<number>(72);
    const [loading, setLoading] = useState(false);

    if (!isAdmin || bookingStatus === 'CANCELLED') return null;

    const handleGenerate = async () => {
        setLoading(true);
        try {
            const res = await fetch(`/api/bookings/${bookingId}/share-link`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ expiryHours }),
            });
            const json = await res.json();
            if (!res.ok || !json.success) {
                notify.error(json.error || 'Failed to generate tracking link');
                return;
            }
            setEnabled(true);
            setShareUrl(json.data.shareUrl);
            setExpiresAt(json.data.expiresAt);
            await navigator.clipboard?.writeText(json.data.shareUrl).catch(() => {});
            notify.success('Live guest tracking link created & copied to clipboard!');
            router.refresh();
        } catch {
            notify.error('Network error while generating tracking link');
        } finally {
            setLoading(false);
        }
    };

    const handleRevoke = async () => {
        setLoading(true);
        try {
            const res = await fetch(`/api/bookings/${bookingId}/share-link`, { method: 'DELETE' });
            const json = await res.json();
            if (!res.ok || !json.success) {
                notify.error(json.error || 'Failed to revoke link');
                return;
            }
            setEnabled(false);
            setShareUrl(null);
            setExpiresAt(null);
            notify.success('Guest tracking link revoked');
            router.refresh();
        } catch {
            notify.error('Failed to revoke tracking link');
        } finally {
            setLoading(false);
        }
    };

    const handleCopy = async () => {
        if (!shareUrl) return;
        await navigator.clipboard.writeText(shareUrl);
        notify.success('Tracking link copied');
    };

    const whatsappHref = shareUrl
        ? `https://wa.me/?text=${encodeURIComponent(
              `Hello ${customerName}, track your live chauffeur & vehicle location here: ${shareUrl}`
          )}`
        : null;

    return (
        <div className="p-4 rounded-xl border bg-muted/20 space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div className="space-y-0.5">
                    <h3 className="font-semibold text-sm flex items-center gap-2">
                        <Share2 className="h-4 w-4 text-primary" />
                        Tourist / Agent Live Trip Link
                        {enabled ? (
                            <Badge variant="outline" className="bg-emerald-500/10 text-emerald-600 border-emerald-500/30 text-[10px]">
                                ACTIVE
                            </Badge>
                        ) : (
                            <Badge variant="outline" className="text-[10px]">INACTIVE</Badge>
                        )}
                    </h3>
                    <p className="text-xs text-muted-foreground">
                        Share a secure, expiring read-only map link showing live GPS location and chauffeur details.
                    </p>
                </div>

                <div className="flex items-center gap-2 flex-wrap">
                    <select
                        value={expiryHours}
                        onChange={(e) => setExpiryHours(Number(e.target.value))}
                        className="h-8 rounded-md border bg-background px-2 text-xs"
                        disabled={loading}
                    >
                        <option value={24}>Valid 24h</option>
                        <option value={72}>Valid 72h</option>
                        <option value={168}>Valid 7 days</option>
                    </select>
                    <Button size="sm" onClick={handleGenerate} disabled={loading} className="h-8 text-xs gap-1.5">
                        {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <LinkIcon className="h-3.5 w-3.5" />}
                        {enabled ? 'Regenerate Link' : 'Generate Link'}
                    </Button>
                    {enabled && (
                        <Button
                            size="sm"
                            variant="outline"
                            onClick={handleRevoke}
                            disabled={loading}
                            className="h-8 text-xs text-destructive hover:text-destructive gap-1"
                        >
                            <Trash2 className="h-3.5 w-3.5" />
                            Revoke
                        </Button>
                    )}
                </div>
            </div>

            {expiresAt && (
                <p className="text-[11px] text-muted-foreground">
                    Expires: <span className="font-medium text-foreground">{formatAppDateTime(expiresAt)}</span>
                    {!shareUrl && enabled && ' (Token hash stored securely — click Regenerate Link to copy a fresh URL.)'}
                </p>
            )}

            {shareUrl && (
                <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 pt-1">
                    <div className="flex-1 px-3 py-2 rounded-md bg-background border text-xs font-mono truncate select-all">
                        {shareUrl}
                    </div>
                    <div className="flex gap-2">
                        <Button type="button" size="sm" variant="outline" onClick={handleCopy} className="h-8 text-xs gap-1">
                            <Copy className="h-3.5 w-3.5" /> Copy
                        </Button>
                        <Button type="button" size="sm" variant="outline" asChild className="h-8 text-xs gap-1">
                            <a href={shareUrl} target="_blank" rel="noopener noreferrer">
                                <ExternalLink className="h-3.5 w-3.5" /> Preview
                            </a>
                        </Button>
                        {whatsappHref && (
                            <Button type="button" size="sm" variant="secondary" asChild className="h-8 text-xs">
                                <a href={whatsappHref} target="_blank" rel="noopener noreferrer">
                                    WhatsApp
                                </a>
                            </Button>
                        )}
                    </div>
                </div>
            )}
        </div>
    );
}
