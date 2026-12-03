'use client';

import React, { useEffect, useState, use } from 'react';
import dynamic from 'next/dynamic';
import { Car, MapPin, Phone, User, Calendar, ShieldCheck, RefreshCw, Clock } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { formatAppDateTime } from '@/lib/date-utils';

const GuestTrackMap = dynamic(
    () => import('@/components/GuestTrackMap').then((m) => m.GuestTrackMap),
    { ssr: false }
);

interface GuestTrackingPayload {
    company: {
        companyName: string;
        logoUrl?: string | null;
        phone?: string | null;
    };
    trip: {
        customerName: string;
        vehicleNo: string;
        status: string;
        destination?: string | null;
        pickupLocation?: string | null;
        dropLocation?: string | null;
        startDate: string;
        endDate?: string | null;
        expiresAt?: string | null;
    };
    vehicle: {
        model?: string | null;
        category?: string | null;
        acType?: string | null;
        seats?: number | null;
    } | null;
    driver: {
        name: string;
        phone?: string | null;
        isLiveTracking: boolean;
    } | null;
    liveLocation: {
        lat: number | null;
        lon: number | null;
        heading: number;
        speed: number;
        lastLocationAt: string | null;
        isFresh: boolean;
    };
    routePolyline?: unknown;
    milestones: { id: string; type: string; timestamp: string }[];
}

export default function GuestTrackingPage({ params }: { params: Promise<{ token: string }> }) {
    const { token } = use(params);
    const [data, setData] = useState<GuestTrackingPayload | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [loading, setLoading] = useState(true);
    const [lastChecked, setLastChecked] = useState<Date | null>(null);

    useEffect(() => {
        let active = true;
        const fetchTracking = async () => {
            try {
                const res = await fetch(`/api/track/${encodeURIComponent(token)}`, { cache: 'no-store' });
                const json = await res.json();
                if (!active) return;
                if (!res.ok || !json.success) {
                    setError(json.error || 'This live trip link is unavailable.');
                    setData(null);
                } else {
                    setData(json.data);
                    setError(null);
                    setLastChecked(new Date());
                }
            } catch {
                if (active) setError('Unable to connect to live tracking updates.');
            } finally {
                if (active) setLoading(false);
            }
        };

        void fetchTracking();
        const interval = setInterval(() => {
            void fetchTracking();
        }, 15000);
        return () => {
            active = false;
            clearInterval(interval);
        };
    }, [token]);

    if (loading) {
        return (
            <div className="min-h-screen flex items-center justify-center bg-background p-6">
                <div className="flex flex-col items-center gap-3 text-muted-foreground">
                    <RefreshCw className="h-6 w-6 animate-spin text-primary" />
                    <p className="text-sm font-medium">Loading live tour tracking...</p>
                </div>
            </div>
        );
    }

    if (error || !data) {
        return (
            <div className="min-h-screen flex items-center justify-center bg-background p-6">
                <Card className="max-w-md w-full text-center">
                    <CardHeader>
                        <CardTitle>Live Trip Link Unavailable</CardTitle>
                        <CardDescription>{error || 'This link may have expired or been revoked.'}</CardDescription>
                    </CardHeader>
                </Card>
            </div>
        );
    }

    const { company, trip, vehicle, driver, liveLocation, routePolyline, milestones } = data;

    return (
        <div className="min-h-screen bg-background py-6 px-4 sm:px-6">
            <div className="max-w-4xl mx-auto space-y-5">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b pb-4">
                    <div>
                        <p className="text-xs font-semibold uppercase tracking-wider text-primary flex items-center gap-1.5">
                            <ShieldCheck className="h-4 w-4" /> Live Chauffeur &amp; Tour Tracker
                        </p>
                        <h1 className="text-2xl font-bold tracking-tight mt-0.5">{company.companyName}</h1>
                        <p className="text-sm text-muted-foreground">Guest Trip for {trip.customerName}</p>
                    </div>
                    <div className="flex items-center gap-2">
                        <Badge
                            variant="outline"
                            className={
                                liveLocation.isFresh
                                    ? 'bg-emerald-500/10 text-emerald-600 border-emerald-500/30 font-semibold'
                                    : 'bg-muted text-muted-foreground'
                            }
                        >
                            {liveLocation.isFresh ? 'LIVE GPS SIGNAL' : trip.status}
                        </Badge>
                        {lastChecked && (
                            <span className="text-xs text-muted-foreground flex items-center gap-1">
                                <Clock className="h-3 w-3" /> {lastChecked.toLocaleTimeString()}
                            </span>
                        )}
                    </div>
                </div>

                <GuestTrackMap
                    lat={liveLocation.lat}
                    lon={liveLocation.lon}
                    vehicleNo={trip.vehicleNo}
                    routePolyline={routePolyline}
                />

                {liveLocation.lat === null && (
                    <p className="text-xs text-muted-foreground text-center">
                        Waiting for the driver to start live GPS broadcasting for this trip.
                    </p>
                )}

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <Card>
                        <CardHeader className="pb-3">
                            <CardTitle className="text-base flex items-center gap-2">
                                <Car className="h-4 w-4 text-primary" /> Assigned Vehicle &amp; Route
                            </CardTitle>
                        </CardHeader>
                        <CardContent className="space-y-2 text-sm">
                            <div className="flex justify-between">
                                <span className="text-muted-foreground">Vehicle Plate</span>
                                <span className="font-bold">{trip.vehicleNo}</span>
                            </div>
                            {vehicle?.model && (
                                <div className="flex justify-between">
                                    <span className="text-muted-foreground">Model / Type</span>
                                    <span>{vehicle.model} {vehicle.category ? `(${vehicle.category})` : ''}</span>
                                </div>
                            )}
                            {trip.destination && (
                                <div className="flex justify-between gap-4">
                                    <span className="text-muted-foreground shrink-0">Destination</span>
                                    <span className="text-right font-medium">{trip.destination}</span>
                                </div>
                            )}
                            {(trip.pickupLocation || trip.dropLocation) && (
                                <div className="pt-1 text-xs text-muted-foreground space-y-1">
                                    {trip.pickupLocation && (
                                        <p className="flex items-center gap-1"><MapPin className="h-3 w-3 text-emerald-500" /> Pickup: {trip.pickupLocation}</p>
                                    )}
                                    {trip.dropLocation && (
                                        <p className="flex items-center gap-1"><MapPin className="h-3 w-3 text-rose-500" /> Drop: {trip.dropLocation}</p>
                                    )}
                                </div>
                            )}
                            <div className="pt-1 text-xs text-muted-foreground flex items-center gap-1.5">
                                <Calendar className="h-3.5 w-3.5" />
                                <span>{formatAppDateTime(trip.startDate)}</span>
                            </div>
                        </CardContent>
                    </Card>

                    <Card>
                        <CardHeader className="pb-3">
                            <CardTitle className="text-base flex items-center gap-2">
                                <User className="h-4 w-4 text-primary" /> Chauffeur &amp; Support
                            </CardTitle>
                        </CardHeader>
                        <CardContent className="space-y-3 text-sm">
                            {driver ? (
                                <div className="space-y-2">
                                    <div className="flex justify-between items-center">
                                        <span className="text-muted-foreground">Assigned Chauffeur</span>
                                        <span className="font-semibold">{driver.name}</span>
                                    </div>
                                    {driver.phone && (
                                        <a
                                            href={`tel:${driver.phone}`}
                                            className="inline-flex items-center gap-2 text-primary font-medium hover:underline text-xs"
                                        >
                                            <Phone className="h-3.5 w-3.5" /> Call Driver: {driver.phone}
                                        </a>
                                    )}
                                </div>
                            ) : (
                                <p className="text-muted-foreground text-xs">Chauffeur assignment pending.</p>
                            )}
                            {company.phone && (
                                <div className="pt-2 border-t text-xs">
                                    <a
                                        href={`tel:${company.phone}`}
                                        className="inline-flex items-center gap-2 text-muted-foreground hover:text-foreground"
                                    >
                                        <Phone className="h-3.5 w-3.5" /> Operator Dispatch: {company.phone}
                                    </a>
                                </div>
                            )}
                            {milestones.length > 0 && (
                                <div className="pt-2 border-t space-y-1">
                                    <p className="text-xs font-semibold text-muted-foreground uppercase">Recent Milestones</p>
                                    {milestones.slice(0, 4).map((m) => (
                                        <div key={m.id} className="flex justify-between text-xs">
                                            <span className="font-medium">{m.type.replace('_', ' ')}</span>
                                            <span className="text-muted-foreground">{formatAppDateTime(m.timestamp)}</span>
                                        </div>
                                    ))}
                                </div>
                            )}
                        </CardContent>
                    </Card>
                </div>
            </div>
        </div>
    );
}
