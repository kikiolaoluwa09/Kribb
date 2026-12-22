import type { MapsProvider } from '../../contracts/adapters.js';

export class FakeMaps implements MapsProvider {
  /** Any address resolves to Lekki Phase 1, except ones that say "unknown". */
  async geocode(address: string) { return /unknown/i.test(address) ? null : { lat: 6.4478, lng: 3.4723 }; }
  async nearby(_: { lat: number; lng: number }) { return [{ name: 'Admiralty Way', kind: 'road', distanceM: 400 }, { name: 'Lekki Market', kind: 'market', distanceM: 1200 }]; }
}
