import { z } from 'zod';
import type { MapsProvider } from '../../contracts/adapters.js';
import { ProviderError } from '../guard.js';
import { callJson } from '../http.js';

const point = z.object({ lat: z.number(), lng: z.number() });
const geocoded = z.object({ status: z.string(), results: z.array(z.object({ geometry: z.object({ location: point }) })).default([]) });
const places = z.object({
  places: z.array(z.object({
    displayName: z.object({ text: z.string() }).optional(), primaryType: z.string().optional(), location: z.object({ latitude: z.number(), longitude: z.number() }),
  })).default([]),
});
const RADIUS_M = 1_500;
const NEARBY_TYPES = ['supermarket', 'market', 'school', 'hospital', 'bus_station', 'pharmacy', 'park'];

const metres = (a: { lat: number; lng: number }, b: { lat: number; lng: number }): number => {
  const rad = (d: number) => (d * Math.PI) / 180;
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return Math.round(2 * 6_371_000 * Math.asin(Math.sqrt(h)));
};

/** Geocoding API, and Places API (New) for what is nearby. */
export const createGoogleMaps = (o: { apiKey: string; geocodeUrl?: string | undefined; placesUrl?: string | undefined }): MapsProvider => ({
  async geocode(address) {
    const query = new URLSearchParams({ address, components: 'country:NG', key: o.apiKey });
    const r = await callJson('maps', `${o.geocodeUrl ?? 'https://maps.googleapis.com/maps/api/geocode/json'}?${query.toString()}`, { method: 'GET' }, geocoded);
    if (r.status === 'ZERO_RESULTS') return null;
    // Errors arrive with HTTP 200. A refused key or an odd request won't get better by asking again.
    if (r.status === 'REQUEST_DENIED' || r.status === 'INVALID_REQUEST') throw new ProviderError('maps', 'rejected', false);
    if (r.status !== 'OK') throw new ProviderError('maps', 'unavailable', false);
    return r.results[0]?.geometry.location ?? null;
  },
  async nearby(p) {
    const r = await callJson('maps', o.placesUrl ?? 'https://places.googleapis.com/v1/places:searchNearby', {
      method: 'POST', headers: { 'x-goog-api-key': o.apiKey, 'x-goog-fieldmask': 'places.displayName,places.primaryType,places.location' },
      body: { includedTypes: NEARBY_TYPES, maxResultCount: 10, rankPreference: 'DISTANCE', locationRestriction: { circle: { center: { latitude: p.lat, longitude: p.lng }, radius: RADIUS_M } } },
    }, places);
    return r.places.flatMap((x) => (x.displayName ? [{ name: x.displayName.text, kind: x.primaryType ?? 'place', distanceM: metres(p, { lat: x.location.latitude, lng: x.location.longitude }) }] : []));
  },
});
