import { NextResponse } from 'next/server';
import { z } from 'zod';
import { calculateRouteOSRMCore } from '@/lib/osrm-core';
import { authenticateBearerOrSession, getClientIp } from '@/lib/security';
import { checkDistributedRateLimit } from '@/lib/rate-limit';

const CoordSchema = z.object({
  lat: z.number().finite().min(-90).max(90),
  lon: z.number().finite().min(-180).max(180),
});

const WaypointSchema = z.object({
  name: z.string().trim().min(1).max(200),
  lat: z.number().finite().min(-90).max(90).optional(),
  lon: z.number().finite().min(-180).max(180).optional(),
});

const DriverRouteRequestSchema = z.object({
  origin: z.string().trim().min(1, 'Origin is required').max(200),
  destination: z.string().trim().min(1, 'Destination is required').max(200),
  originCoords: CoordSchema.optional().nullable(),
  destCoords: CoordSchema.optional().nullable(),
  waypoints: z.array(WaypointSchema).max(15).optional(),
});

// POST: High-speed server-side OSRM driving route calculator for Driver App
// Avoids mobile carrier CGNAT / Cloudflare blocking on Dialog & Mobitel
export async function POST(req: Request) {
  try {
    const authRes = await authenticateBearerOrSession(req, ['DRIVER', 'ADMIN', 'OWNER']);
    if (!authRes.authenticated) {
      return NextResponse.json({ success: false, error: authRes.error }, { status: authRes.status });
    }

    const ip = getClientIp(req);
    const { limited } = await checkDistributedRateLimit(`driver-route:${authRes.userId}:${ip}`, 60, 60 * 1000);
    if (limited) {
      return NextResponse.json(
        { success: false, error: 'Too many route calculation requests. Please wait a moment.' },
        { status: 429 }
      );
    }

    const rawBody = await req.json().catch(() => null);
    const parsed = DriverRouteRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return NextResponse.json(
        { success: false, error: parsed.error.issues[0]?.message || 'Origin and destination are required' },
        { status: 400 }
      );
    }
    const { origin, destination, originCoords, destCoords, waypoints } = parsed.data;

    const routeResult = await calculateRouteOSRMCore(origin, destination, {
      originCoords: originCoords ?? undefined,
      destCoords: destCoords ?? undefined,
      waypoints: waypoints && waypoints.length > 0 ? waypoints : undefined,
    });

    if (!routeResult.success) {
      return NextResponse.json({ success: false, error: routeResult.error }, { status: 422 });
    }

    // Direct baseline calculation if intermediate waypoints exist
    let directDistanceKm = routeResult.distanceKm;
    let directCoordinates = routeResult.coordinates;
    if (waypoints && waypoints.length > 0 && originCoords && destCoords) {
      try {
        const directRes = await calculateRouteOSRMCore(origin, destination, {
          originCoords,
          destCoords,
        });
        if (directRes.success) {
          directDistanceKm = directRes.distanceKm;
          directCoordinates = directRes.coordinates;
        }
      } catch {
        // use fallback direct
      }
    }

    const distKm = routeResult.distanceKm || 0;
    const dirKm = directDistanceKm || 0;
    const relativeExtraKm = Math.max(0, Math.round((distKm - dirKm) * 10) / 10);

    return NextResponse.json({
      success: true,
      distanceKm: routeResult.distanceKm,
      totalDistanceKm: routeResult.distanceKm,
      directDistanceKm,
      relativeExtraKm,
      durationText: routeResult.durationText,
      totalDurationText: routeResult.durationText,
      coordinates: routeResult.coordinates, // [[lat, lon], ...]
      directCoordinates,
      routeGeoJson: {
        type: 'LineString',
        coordinates: (routeResult.coordinates || []).map(([lat, lon]: [number, number]) => [lon, lat]),
      },
      directGeoJson: {
        type: 'LineString',
        coordinates: (directCoordinates || []).map(([lat, lon]: [number, number]) => [lon, lat]),
      },
      legs: routeResult.legs || [],
      waypoints: routeResult.waypoints || [],
    });
  } catch (error: unknown) {
    console.error('Server route calculation error:', error);
    return NextResponse.json(
      { success: false, error: 'Internal route calculation error' },
      { status: 500 }
    );
  }
}
