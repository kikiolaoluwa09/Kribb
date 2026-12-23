import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import type { Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { schema } from '../../platform/db/index.js';
import { createDiscovery } from './discovery.js';
import { createDocuments } from './documents.js';
import { createDrafts } from './drafts.js';
import { createJobs } from './jobs.js';
import { createMedia } from './media.js';
import { createReview } from './review.js';
import { createSaved } from './saved.js';
import { createStore, type Listing } from './store.js';

const { areas, listingMedia: m } = schema;
export const createServices = (ctx: AppContext) => {
  const store = createStore(ctx);
  const media = createMedia(ctx, store);
  const documents = createDocuments(ctx, store);
  const drafts = createDrafts(ctx, store, media, documents);
  const review = createReview(ctx, store, documents);
  const jobs = createJobs(ctx, store);
  const discovery = createDiscovery(ctx, store, documents, jobs);
  const saved = createSaved(ctx, store, discovery, jobs);
  return {
    ctx, store, media, documents, drafts, review, jobs, discovery, saved,
    async areasOf(rows: Pick<Listing, 'areaId'>[]) {
      const ids = [...new Set(rows.flatMap((r) => (r.areaId ? [r.areaId] : [])))];
      const found = ids.length === 0 ? [] : await ctx.db.replica.select({ id: areas.id, name: areas.name, lga: areas.lga }).from(areas).where(inArray(areas.id, ids));
      return new Map(found.map((a) => [a.id, a]));
    },
    /** The storage key of each home's first ready photo. */
    async coversOf(ids: Uuid[]) {
      const found = ids.length === 0 ? [] : await ctx.db.replica.selectDistinctOn([m.listingId], { id: m.listingId, key: m.storageKey }).from(m)
        .where(and(inArray(m.listingId, ids), eq(m.kind, 'photo'), eq(m.status, 'ready'), isNull(m.removedAt))).orderBy(m.listingId, asc(m.position), asc(m.id));
      return new Map(found.map((p) => [p.id, p.key]));
    },
  };
};
export type Services = ReturnType<typeof createServices>;
