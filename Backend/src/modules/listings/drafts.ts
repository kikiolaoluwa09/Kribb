import { randomInt } from 'node:crypto';
import { and, desc, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import type { Kobo, Tx, Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { ProviderError } from '../../adapters/guard.js';
import { q, schema } from '../../platform/db/index.js';
import { fail, invalidField } from '../../platform/errors/index.js';
import { assertVersion } from '../../platform/http/request.js';
import { newId } from '../../platform/ids.js';
import type { Documents } from './documents.js';
import type { Gallery, MediaService } from './media.js';
import { isPublished, type Listing, type OwnerRole, type Point, type Store, type User } from './store.js';

const { listings: l, listingEditLog: log, areas } = schema;
export interface Edit {
  title?: string | null | undefined; description?: string | null | undefined; features?: string[] | undefined; bedrooms?: number | null | undefined; bathrooms?: number | null | undefined; floor_area_m2?: number | null | undefined;
  annual_rent?: Kobo | null | undefined; caution_deposit?: Kobo | undefined; private_minimum?: Kobo | null | undefined; open_to_offers?: boolean | undefined; available_from?: string | null | undefined;
  address_line?: string | null | undefined; area_id?: Uuid | null | undefined; pin?: Point | null | undefined; showing_mode?: 'agent' | 'direct' | null | undefined;
}
const CONTENT = ['description', 'features'] as const;
const REQUIRED = { title: 'title', bedrooms: 'bedrooms', bathrooms: 'bathrooms', annual_rent: 'annualRent', address_line: 'addressLine', area_id: 'areaId', pin: 'pin', showing_mode: 'showingMode' } as const satisfies Record<string, keyof Listing>;
const EDITABLE = new Set(['draft', 'in_review', 'changes_requested', 'live', 'paused', 'on_hold', 'unavailable']);
export const point = (p: Point): SQL => sql`ST_SetSRID(ST_MakePoint(${p.lng}, ${p.lat}), 4326)::geography`;
const plain = (t: string) => ` ${t.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()} `;

/** Free text is public, so it can't hold what R10 hides. */
const assertNoAddress = (r: Pick<Listing, 'title' | 'description' | 'addressLine'>): void => {
  if (!r.addressLine || plain(r.addressLine).trim().split(' ').length < 2) return;
  for (const [name, text] of [['title', r.title], ['description', r.description]] as const) if (text && plain(text).includes(plain(r.addressLine))) throw invalidField(name, 'contains_the_address');
};

export const createDrafts = (ctx: AppContext, store: Store, media: MediaService, documents: Documents) => {
  const assertEditable = (row: Listing) => { if (!EDITABLE.has(row.status)) throw fail('STATE_CHANGED', { current_state: row.status }); };

  /** Checks an edit against the row it applies to and turns it into columns. */
  const columns = async (tx: Tx, row: Listing, b: Edit): Promise<{ set: Record<string, unknown>; review: string | null; moved: boolean }> => {
    const set: Record<string, unknown> = {};
    const put = (column: keyof Listing, value: unknown) => { if (value !== undefined) set[column] = value; };
    put('title', b.title); put('description', b.description); put('features', b.features && [...new Set(b.features)]); put('bedrooms', b.bedrooms); put('bathrooms', b.bathrooms);
    put('floorAreaM2', b.floor_area_m2); put('annualRent', b.annual_rent); put('cautionDeposit', b.caution_deposit); put('privateMinimum', b.private_minimum); put('openToOffers', b.open_to_offers);
    put('availableFrom', b.available_from); put('addressLine', b.address_line); put('areaId', b.area_id); put('showingMode', b.showing_mode);
    if (b.features) {
      const known = new Set((await ctx.config.getConfig('listing.features', ctx.clock.now())).map((f) => f.code));
      if (b.features.some((f) => !known.has(f))) throw invalidField('features', 'unknown');
    }
    if (b.area_id && !(await store.area(b.area_id, tx))) throw invalidField('area_id', 'unknown');
    const now = await store.pins(row.id, tx);
    const pinMoved = b.pin !== undefined && JSON.stringify(b.pin) !== JSON.stringify(now.pin);
    if (pinMoved) {
      set['pin'] = b.pin ? point(b.pin) : null;
      set['publicPin'] = b.pin ? await publicPin(point(b.pin)) : null;
    }
    const next: Listing = { ...row, ...set };
    if (next.privateMinimum !== null && next.annualRent !== null && next.privateMinimum > next.annualRent) throw invalidField('private_minimum', 'above_the_rent');
    if (row.status !== 'draft') {
      const missing = Object.entries(REQUIRED).filter(([, c]) => next[c] === null).map(([name]) => [name, 'required']);
      if (missing.length > 0) throw fail('VALIDATION_FAILED', { fields: Object.fromEntries(missing) });
    }
    assertNoAddress(next);
    const moved = pinMoved || next.addressLine !== row.addressLine || next.areaId !== row.areaId;
    if (moved) {
      set['searchText'] = await store.searchText(tx, next.areaId, next.addressLine);
      if (next.addressLine) Object.assign(set, { geocodeStatus: 'pending', geocodeDistanceM: null });
    }
    return { set, moved: moved && next.addressLine !== null, review: moved ? 'address_changed' : next.annualRent !== row.annualRent ? 'rent_changed' : null };
  };
  /** Worked out once per pin and stored: a new offset for each request could be averaged back to the home. */
  const publicPin = async (pin: SQL): Promise<SQL> => {
    const { min, max } = await ctx.config.getConfig('listing.public_pin_offset_m', ctx.clock.now());
    return sql`ST_Project(${pin}, ${randomInt(min, max + 1)}::float8, radians(${randomInt(0, 360_000) / 1000}::float8))`;
  };
  const askMaps = (tx: Tx, id: Uuid) => ctx.emit(tx, { type: 'listing.geocode_requested', aggregate: 'listing', aggregateId: id, payload: { listing_id: id } });

  const create = async (tx: Tx, actor: User, b: Edit): Promise<Listing> => {
    await ctx.authorize(actor, 'listing.create', { context: { accountStatus: 'active' }, entity: { type: 'listing', id: null }, tx });
    const id = newId();
    const [blank] = await q(tx).insert(l).values({ id, ownerId: actor.id, status: 'draft', features: [], createdAt: ctx.clock.now() }).returning();
    const { set, moved } = await columns(tx, blank!, b);
    if (moved) await askMaps(tx, id);
    await ctx.audit(tx, { actor, action: 'listing.created', entity: { type: 'listing', id } });
    return Object.keys(set).length === 0 ? blank! : (await q(tx).update(l).set(set).where(eq(l.id, id)).returning())[0]!;
  };

  const edit = (actor: User, id: Uuid, expected: number, b: Edit) => ctx.db.tx(async (tx) => {
    // Letting it directly can put it live, and the limit's lock comes before the row's.
    let row = b.showing_mode === 'direct' ? (await store.lockToGoLive(tx, [id]))[0] ?? (await store.lock(tx, id)) : await store.lock(tx, id);
    const fields = (Object.keys(b) as (keyof Edit)[]).filter((k) => b[k] !== undefined);
    if (actor.role === 'agent') {
      await store.authorize(actor, row, 'listing.manage', tx);
      if (fields.some((f) => !(CONTENT as readonly string[]).includes(f))) throw fail('MANDATE_SCOPE');
      for (const f of fields) await store.authorize(actor, row, 'listing.edit_content', tx, f as (typeof CONTENT)[number]);
    } else await store.authorize(actor, row, 'listing.edit_core', tx);
    assertVersion(expected, row.version);
    assertEditable(row);
    const before = row;
    const { set, review, moved } = await columns(tx, row, b);
    // A home someone is renting keeps the rent and address they agreed to.
    if (review && (row.status === 'on_hold' || row.status === 'unavailable')) throw fail('STATE_CHANGED', { current_state: row.status });
    if (Object.keys(set).length === 0) return row;
    row = await store.save(tx, row, set);
    for (const f of CONTENT) if (b[f] !== undefined) await media.logEdit(tx, row, actor.id, f, before[f], row[f]);
    // Field names only: what was typed may be private.
    await ctx.audit(tx, { actor, action: 'listing.edited', entity: { type: 'listing', id }, before: { version: before.version, annual_rent: before.annualRent }, after: { version: row.version, annual_rent: row.annualRent, fields } });
    if (moved) await askMaps(tx, id);
    if (review) {
      if (['live', 'paused'].includes(row.status) || (row.status === 'in_review' && row.approvedAt)) row = await store.sendForReview(tx, row, actor, review);
      if (moved) row = (await q(tx).update(l).set({ checks: await documents.current(row, tx) }).where(eq(l.id, id)).returning())[0]!;
    } else if (isPublished(row.status)) row = await store.snapshot(tx, row);
    // Choosing to let it directly is the other way out of "waiting for an agent" (G-13).
    if (row.status === 'in_review' && row.approvedAt && before.showingMode === 'agent' && row.showingMode === 'direct') {
      return (await store.goLive(tx, row, { actor: { type: 'system', job: 'listing.go_live' }, fresh: true, overLimit: 'pause', reason: 'approved' })).row;
    }
    return row;
  });

  const submit = async (tx: Tx, actor: User, id: Uuid): Promise<Listing> => {
    const row = await store.lock(tx, id);
    await store.authorize(actor, row, 'listing.edit_core', tx);
    if (row.status !== 'draft' && row.status !== 'changes_requested') throw fail('STATE_CHANGED', { current_state: row.status });
    const fields: Record<string, string> = Object.fromEntries(Object.entries(REQUIRED).filter(([, c]) => row[c] === null).map(([name]) => [name, 'required']));
    if (Object.keys(fields).length > 0) throw fail('VALIDATION_FAILED', { fields });
    const ready = (await store.photos(id, tx)).filter((p) => p.status === 'ready');
    const required = await store.minPhotos();
    if (ready.length < required) throw fail('PHOTOS_REQUIRED', { required, ready: ready.length });
    if (!(await ctx.ports.verification.isApproved({ type: 'user', id: row.ownerId }, 'identity', ctx.clock.now()))) fields['identity'] = 'not_checked_yet';
    for (const s of await documents.states(row, tx)) if (s.state !== 'approved' && s.state !== 'in_review') fields[`documents.${s.kind}`] = s.state;
    if (Object.keys(fields).length > 0) throw fail('VALIDATION_FAILED', { fields });
    return store.sendForReview(tx, row, actor, 'submitted');
  };

  /** Reverses the agent's own latest change to a field, while nobody has edited it since. */
  const undo = async (tx: Tx, actor: User, id: Uuid, editId: Uuid): Promise<Listing> => {
    let row = await store.lock(tx, id);
    await store.authorize(actor, row, 'listing.manage', tx);
    const [change] = await q(tx).select().from(log).where(and(eq(log.id, editId), eq(log.listingId, id), eq(log.actorId, actor.id)));
    if (!change) throw fail('NOT_FOUND');
    const field = change.field as 'photos' | 'description' | 'features';
    await store.authorize(actor, row, 'listing.edit_content', tx, field);
    assertEditable(row);
    const [latest] = await q(tx).select({ id: log.id }).from(log).where(and(eq(log.listingId, id), eq(log.field, field), isNull(log.undoneAt))).orderBy(desc(log.createdAt), desc(log.id)).limit(1);
    if (latest?.id !== editId) throw fail('STATE_CHANGED', { edited_since: true });
    if (field === 'description') assertNoAddress({ ...row, description: change.oldValue as string | null }); // the address may have changed since
    if (field === 'photos') await media.restore(tx, row, change.oldValue as Gallery);
    row = await store.save(tx, row, field === 'photos' ? {} : { [field]: change.oldValue });
    await q(tx).update(log).set({ undoneAt: ctx.clock.now() }).where(eq(log.id, editId));
    await ctx.audit(tx, { actor, action: 'listing.edit_undone', entity: { type: 'listing', id }, after: { edit_id: editId, field } });
    return isPublished(row.status) ? store.snapshot(tx, row) : row;
  };

  /** The edits this person could undo now: the latest to each field, where it is theirs. */
  const undoable = async (id: Uuid, actorId: Uuid) => {
    const latest = await ctx.db.primary.selectDistinctOn([log.field], { id: log.id, field: log.field, at: log.createdAt, actorId: log.actorId }).from(log).where(and(eq(log.listingId, id), isNull(log.undoneAt))).orderBy(log.field, desc(log.createdAt), desc(log.id));
    return latest.filter((e) => e.actorId === actorId).map((e) => ({ id: e.id, field: e.field as 'photos' | 'description' | 'features', at: e.at!.toISOString() }));
  };

  // ── Availability ────────────────────────────────────────────
  const confirmAvailability = async (tx: Tx, actor: User, id: Uuid): Promise<Listing> => {
    const row = await store.lock(tx, id);
    await store.authorize(actor, row, 'listing.confirm_availability', tx);
    if (row.status !== 'live') throw fail('STATE_CHANGED', { current_state: row.status, pause_reason: row.pauseReason });
    await ctx.audit(tx, { actor, action: 'listing.availability_confirmed', entity: { type: 'listing', id } });
    return store.save(tx, row, { availabilityConfirmedAt: ctx.clock.now(), availabilityStage: null });
  };
  const pause = async (tx: Tx, actor: User, id: Uuid): Promise<Listing> => {
    const row = await store.lock(tx, id);
    await store.authorize(actor, row, 'listing.change_availability', tx);
    if (row.status !== 'live') throw fail('STATE_CHANGED', { current_state: row.status });
    return store.move(tx, row, 'paused', { actor, reason: 'owner', set: { pauseReason: 'owner' } });
  };
  const resume = async (tx: Tx, actor: User, id: Uuid): Promise<Listing> => {
    await store.authorize(actor, await store.get(id, tx), 'listing.change_availability', tx);
    const [row] = await store.lockToGoLive(tx, [id]);
    if (row!.status !== 'paused' || row!.pauseReason === 'report' || !row!.approvedAt) throw fail('STATE_CHANGED', { current_state: row!.status, pause_reason: row!.pauseReason });
    return (await store.goLive(tx, row!, { actor, fresh: false, overLimit: 'refuse', reason: 'resumed' })).row;
  };
  /** Before an offer is accepted, archiving is fine: 03 closes the open deals when it sees the status change (T30, G-06). */
  const archive = (actor: User, id: Uuid) => ctx.db.tx(async (tx) => {
    const row = await store.lock(tx, id);
    await store.authorize(actor, row, 'listing.change_availability', tx);
    if (row.status === 'archived') return;
    const open = await ctx.ports.deals.openOnListing(id, tx);
    if (open.some((d) => d.status !== 'INQUIRY' && d.status !== 'NEGOTIATING')) throw fail('STATE_CHANGED', { current_state: row.status, open_deal: true });
    await store.move(tx, row, 'archived', { actor, reason: 'owner' });
  });

  /** Chooses which homes use the plan's live places. Homes in a deal keep theirs. */
  const activeSet = async (tx: Tx, actor: User, wanted: Uuid[]): Promise<Listing[]> => {
    const role = actor.role as OwnerRole;
    const ids = role === 'agent' ? await ctx.ports.mandates.activeListingIds(actor.id) : [];
    const mine = role === 'agent' && ids.length === 0 ? [] : await q(tx).select({ id: l.id }).from(l)
      .where(and(role === 'agent' ? inArray(l.id, ids) : eq(l.ownerId, actor.id), inArray(l.status, ['live', 'on_hold', 'unavailable', 'paused']), isNull(l.deletedAt)));
    if (wanted.some((id) => !mine.some((r) => r.id === id))) throw fail('NOT_FOUND');
    const rows = await store.lockToGoLive(tx, mine.map((r) => r.id));
    const chosen = new Set(wanted);
    const off: Listing[] = [];
    for (const r of rows) {
      if (chosen.has(r.id) || r.status === 'paused') continue;
      if (r.status !== 'live' || (await ctx.ports.deals.openOnListing(r.id, tx)).length > 0) throw invalidField('listing_ids', 'must_include_homes_in_a_deal');
      off.push(r);
    }
    const on = rows.filter((r) => chosen.has(r.id) && r.status === 'paused');
    // An agent may bring back only what their own plan paused; the rest is the landlord's choice.
    if (on.some((r) => r.pauseReason === 'report' || !r.approvedAt || (role === 'agent' && (r.pauseReason !== 'plan_limit' || r.pausedForId !== actor.id)))) throw invalidField('listing_ids', 'cannot_go_live');
    const { plan, limit } = await store.planOf(actor.id, role, tx);
    if (limit !== null && chosen.size > limit) throw fail('LISTING_LIMIT_REACHED', { limit, plan });
    for (const r of off) await store.move(tx, r, 'paused', { actor, reason: 'plan_limit', set: { pauseReason: 'plan_limit', pausedForId: actor.id } });
    for (const r of on) await store.goLive(tx, r, { actor, fresh: false, overLimit: 'refuse', reason: 'resumed' });
    return Promise.all(rows.map((r) => store.get(r.id, tx)));
  };

  // ── Maps ────────────────────────────────────────────────────
  /** Fills in what the map service knows. The landlord's own pin always stands. */
  const locate = async (id: Uuid): Promise<void> => {
    const row = await store.get(id).catch(() => null);
    if (row?.geocodeStatus !== 'pending' || !row.addressLine) return;
    const area = await store.area(row.areaId);
    let found: Point | null;
    try { found = await ctx.adapters.maps.geocode([row.addressLine, area?.name, area?.lga, 'Lagos', 'Nigeria'].filter(Boolean).join(', ')); } catch (e) {
      if (e instanceof ProviderError) return ctx.logger.warn('geocoding postponed', { provider: 'maps', reason: e.kind }); // the hourly job asks again
      throw e;
    }
    const { publicPin: shown } = await store.pins(id);
    // From the public pin: distances from the real one would give the home away.
    const nearby = shown ? await ctx.adapters.maps.nearby(shown).catch(() => null) : [];
    if (nearby === null) return;
    await ctx.db.primary.update(l).set({
      geocodeStatus: found ? 'done' : 'not_found', nearby: nearby.map((n) => ({ name: n.name, kind: n.kind, distance_m: Math.round(n.distanceM / 50) * 50 })),
      geocodeDistanceM: found ? sql`round(ST_Distance(${l.pin}, ${point(found)}))::int` : null,
    }).where(and(eq(l.id, id), eq(l.version, row.version), eq(l.geocodeStatus, 'pending')));
  };
  const locateWaiting = async (): Promise<void> => {
    const rows = await ctx.db.primary.select({ id: l.id }).from(l).where(and(eq(l.geocodeStatus, 'pending'), isNull(l.deletedAt))).orderBy(l.createdAt).limit(100);
    for (const { id } of rows) await locate(id);
  };

  const areaSearch = (text: string) => {
    const like = `%${text.replace(/[\\%_]/g, '\\$&')}%`;
    return ctx.db.replica.select({ id: areas.id, name: areas.name, lga: areas.lga }).from(areas)
      .where(text ? sql`${areas.name} ILIKE ${like} OR ${areas.lga} ILIKE ${like} OR similarity(${areas.name}, ${text}) > 0.3` : undefined)
      .orderBy(...(text ? [sql`similarity(${areas.name}, ${text}) DESC`] : []), areas.name).limit(20);
  };
  return { create, edit, submit, undo, undoable, confirmAvailability, pause, resume, archive, activeSet, locate, locateWaiting, areaSearch };
};
export type Drafts = ReturnType<typeof createDrafts>;
