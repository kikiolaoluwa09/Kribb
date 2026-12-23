import type { KribbModule } from '../context.js';
import { authModule } from './auth/index.js';
import { casesModule } from './cases/index.js';
import { dealRoomModule } from './deal-room/index.js';
import { listingsModule } from './listings/index.js';
import { paymentsModule } from './payments/index.js';
import { termsModule } from './terms/index.js';

/** Prompts 01 to 12 each add one line here. */
export const modules: readonly KribbModule[] = [authModule, listingsModule, dealRoomModule, termsModule, paymentsModule, casesModule];
