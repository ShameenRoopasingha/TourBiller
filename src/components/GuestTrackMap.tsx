'use client';

import React, { useEffect, useRef } from 'react';
import type * as LeafletNS from 'leaflet';
import 'leaflet/dist/leaflet.css';

interface GuestTrackMapProps {
    lat: number | null;
    lon: number | null;
    vehicleNo: string;
    routePolyline?: unknown;
}

export function GuestTrackMap({ lat, lon, vehicleNo, routePolyline }: GuestTrackMapProps) {
    const containerRef = useRef<HTMLDivElement>(null);
    const mapRef = useRef<LeafletNS.Map | null>(null);
    const markerRef = useRef<LeafletNS.CircleMarker | null>(null);

    useEffect(() => {
        let active = true;
        if (!containerRef.current) return;

        (async () => {
            const L = await import('leaflet');
            if (!active || !containerRef.current) return;

            if (!mapRef.current) {
                const defaultLat = lat ?? 7.8731;
                const defaultLon = lon ?? 80.7718;
                const map = L.map(containerRef.current, {
                    center: [defaultLat, defaultLon],
                    zoom: lat && lon ? 13 : 8,
                    zoomControl: true,
                });

                L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
                    attribution: '&copy; OpenStreetMap contributors',
                    maxZoom: 19,
                }).addTo(map);

                if (Array.isArray(routePolyline) && routePolyline.length > 1) {
                    const coords = routePolyline.filter(
                        (pt): pt is [number, number] =>
                            Array.isArray(pt) &&
                            pt.length >= 2 &&
                            typeof pt[0] === 'number' &&
                            typeof pt[1] === 'number'
                    );
                    if (coords.length > 1) {
                        const line = L.polyline(coords, { color: '#e8732a', weight: 4, opacity: 0.75 }).addTo(map);
                        if (lat === null || lon === null) {
                            map.fitBounds(line.getBounds(), { padding: [32, 32] });
                        }
                    }
                }

                mapRef.current = map;
            }

            const map = mapRef.current;
            if (map && lat !== null && lon !== null) {
                if (markerRef.current) {
                    markerRef.current.setLatLng([lat, lon]);
                } else {
                    markerRef.current = L.circleMarker([lat, lon], {
                        radius: 10,
                        color: '#ffffff',
                        weight: 3,
                        fillColor: '#e8732a',
                        fillOpacity: 1,
                    })
                        .bindTooltip(vehicleNo, { permanent: true, direction: 'top', offset: [0, -10] })
                        .addTo(map);
                }
                map.setView([lat, lon], Math.max(map.getZoom(), 13), { animate: true });
            }
        })();

        return () => {
            active = false;
        };
    }, [lat, lon, vehicleNo, routePolyline]);

    useEffect(() => {
        return () => {
            if (mapRef.current) {
                mapRef.current.remove();
                mapRef.current = null;
                markerRef.current = null;
            }
        };
    }, []);

    return (
        <div
            ref={containerRef}
            className="w-full h-[320px] sm:h-[400px] rounded-xl overflow-hidden border bg-muted/20"
        />
    );
}
