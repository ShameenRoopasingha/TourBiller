'use server';

import { getBusinessProfile } from '@/lib/actions';
import { requireAuth } from '@/lib/auth-guard';
import { checkDistributedRateLimit } from '@/lib/rate-limit';
import {
  isValidLatLon,
  sanitizeCountryCode,
  searchPlacesOSMCore,
  geocodePlaceCore,
  calculateRouteOSRMCore,
  type PlaceSuggestion,
  type RoutePoint,
  type RouteLeg,
  type FuelEstimate,
  type RouteResult,
} from '@/lib/osrm-core';

export type { PlaceSuggestion, RoutePoint, RouteLeg, FuelEstimate, RouteResult };

export async function searchPlacesOSM(
  query: string,
  explicitCountryCode?: string
): Promise<PlaceSuggestion[]> {
  const authCheck = await requireAuth();
  if (!authCheck.authorized) return [];

  const { limited } = await checkDistributedRateLimit(`osrm-search:${authCheck.userId}`, 60, 60 * 1000);
  if (limited) return [];

  let activeCountryCode = sanitizeCountryCode(explicitCountryCode);
  if (!activeCountryCode) {
    try {
      const profileResult = await getBusinessProfile();
      if (profileResult.success && profileResult.data?.countryCode) {
        activeCountryCode = sanitizeCountryCode(profileResult.data.countryCode);
      }
    } catch {
      // ignore
    }
  }

  return searchPlacesOSMCore(query, activeCountryCode);
}

export async function geocodePlace(place: string, countryCode?: string): Promise<RoutePoint | null> {
  const authCheck = await requireAuth();
  if (!authCheck.authorized) return null;

  const { limited } = await checkDistributedRateLimit(`osrm-geocode:${authCheck.userId}`, 60, 60 * 1000);
  if (limited) return null;

  return geocodePlaceCore(place, sanitizeCountryCode(countryCode));
}

export async function calculateRouteOSRM(
  origin: string,
  destination: string,
  optionsOrOriginCoords?:
    | {
        originCoords?: { lat: number; lon: number };
        destCoords?: { lat: number; lon: number };
        waypoints?: Array<{ name: string; lat?: number; lon?: number }>;
        isRoundTrip?: boolean;
        optimizeWaypoints?: boolean;
        fuelKmPerLiter?: number;
        fuelPricePerLiter?: number;
      }
    | {
        lat: number;
        lon: number;
      },
  legacyDestCoords?: { lat: number; lon: number }
): Promise<RouteResult> {
  const authCheck = await requireAuth();
  if (!authCheck.authorized) {
    return { success: false, error: 'Unauthorized' };
  }

  const { limited } = await checkDistributedRateLimit(`osrm-route:${authCheck.userId}`, 60, 60 * 1000);
  if (limited) {
    return { success: false, error: 'Too many route requests. Please wait a moment.' };
  }

  if (optionsOrOriginCoords && 'lat' in optionsOrOriginCoords && !isValidLatLon(optionsOrOriginCoords.lat, optionsOrOriginCoords.lon)) {
    return { success: false, error: 'Invalid origin coordinates' };
  }
  if (legacyDestCoords && !isValidLatLon(legacyDestCoords.lat, legacyDestCoords.lon)) {
    return { success: false, error: 'Invalid destination coordinates' };
  }

  return calculateRouteOSRMCore(origin, destination, optionsOrOriginCoords, legacyDestCoords);
}
