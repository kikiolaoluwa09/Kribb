import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import type { ParsedEvent, VideoEvent } from '../../contracts/adapters.js';
import type { Tx, Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { q, schema } from '../../platform/db/index.js';
import { fail, invalidField } from '../../platform/errors/index.js';
import { newId } from '../../platform/ids.js';
import type { UploadUrl } from '../../platform/uploads/index.js';
import { addMinutes } from '../../platform/time/index.js';
import { isPublished, type Listing, type Media, type Store, type User } from './store.js';

export const PHOTO = 'listing_photo';
export const DOCUMENT = 'listing_document';
export const VIDEO = 'listing_video';
export const PHOTO_SIZES = [400, 800, 1600] as const;
export const PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/heic'] as const;
export const VIDEO_TYPES = ['video/mp4', 'video/quicktime'] as const;
export const DOCUMENT_TYPES = ['application/pdf', 'image/jpeg', 'image/png'] as const;
export const PHOTO_MAX_BYTES = 15 * 1024 * 1024;
export const VIDEO_MAX_BYTES = 500 * 1024 * 1024;
export const DOCUMENT_MAX_BYTES = 10 * 1024 * 1024;
export const PHOTO_MIN_EDGE = 1_024;
const VIDEO_MAX_SECONDS = 180;
const m = schema.listingMedia;
const log = schema.listingEditLog;

export type EditField = 'photos' | 'description' | 'features';
export interface Gallery { photos: { id: Uuid; room_label: string | null }[]; video: Uuid | null }
export type UploadRequest =
  | { kind: 'photo'; content_type: string; size: number; room_label: string; media_id?: Uuid | undefined }
  | { kind: 'video'; content_type: string; size: number }
  | { kind: 'document'; content_type: string; size: number; media_id?: Uuid | undefined };
const CLOSED = new Set(['rejected', 'let', 'archived']);

export const createMedia = (ctx: AppContext, store: Store) => {
  const assertOpen = (row: Listing) => { if (CLOSED.has(row.status)) throw fail('STATE_CHANGED', { current_state: row.status }); };
  const mine = (id: Uuid, listingId: Uuid) => and(eq(m.id, id), eq(m.listingId, listingId), isNull(m.removedAt));
  /** What the edit log keeps: sent photos only, so an upload that never finished isn't an edit. */
  const gallery = async (tx: Tx, id: Uuid): Promise<Gallery> => {
    const [photos, video] = [await store.photos(id, tx), await store.video(id, tx)];
    return { photos: photos.filter((p) => p.status !== 'uploading').map((p) => ({ id: p.id, room_label: p.roomLabel })), video: video?.status === 'ready' ? video.id : null };
  };

  /** Records a change to a field an agent may edit, whoever made it, so an undo can tell whether someone edited it since. */
  const logEdit = async (tx: Tx, row: Listing, actorId: Uuid, field: EditField, before: unknown, after: unknown): Promise<void> => {
    if (JSON.stringify(before) === JSON.stringify(after)) return;
    const id = newId();
    await q(tx).insert(log).values({ id, listingId: row.id, actorId, field, oldValue: sql`${JSON.stringify(before)}::jsonb`, newValue: sql`${JSON.stringify(after)}::jsonb`, createdAt: ctx.clock.now() });
    if (actorId === row.ownerId) return;
    await ctx.emit(tx, { type: 'listing.edited_by_agent', aggregate: 'listing', aggregateId: row.id, audience: [row.ownerId], payload: { listing_id: row.id, edit_id: id, agent_id: actorId, field } });
  };
  const changed = async (tx: Tx, row: Listing): Promise<void> => { if (isPublished(row.status)) await store.snapshot(tx, row); };

  /** Checks permission and size first, then asks storage or the video service for a place to send the file. */
  const uploadUrl = async (actor: User, listingId: Uuid, b: UploadRequest): Promise<UploadUrl> => {
    const row = await store.get(listingId);
    await store.authorize(actor, row, b.kind === 'document' ? 'listing.edit_core' : 'listing.edit_content', undefined, 'photos');
    assertOpen(row);
    if (b.kind === 'document') return ctx.uploads.requestUrl({ owner: actor.id, purpose: DOCUMENT, content_type: b.content_type, size: b.size, ...(b.media_id ? { media_id: b.media_id } : {}) });
    const base = { listingId, storageKey: 'waiting', status: 'uploading', uploadedBy: actor.id, createdAt: ctx.clock.now() };

    if (b.kind === 'photo') {
      if (b.media_id) {
        const [old] = await ctx.db.primary.select().from(m).where(and(mine(b.media_id, listingId), eq(m.kind, 'photo'), eq(m.uploadedBy, actor.id), inArray(m.status, ['uploading', 'failed'])));
        if (!old) throw fail('NOT_FOUND');
      } else {
        const max = await ctx.config.getConfig('listing.max_photos', ctx.clock.now());
        if ((await store.photos(listingId)).filter((p) => p.status !== 'uploading').length >= max) throw invalidField('photos', 'too_many');
      }
      const url = await ctx.uploads.requestUrl({ owner: actor.id, purpose: PHOTO, content_type: b.content_type, size: b.size, ...(b.media_id ? { media_id: b.media_id } : {}) });
      await ctx.db.primary.insert(m).values({ ...base, id: url.media_id, kind: 'photo', roomLabel: b.room_label, position: 999 })
        .onConflictDoUpdate({ target: m.id, set: { status: 'uploading', failureReason: null, roomLabel: b.room_label } });
      return url;
    }

    if (!(VIDEO_TYPES as readonly string[]).includes(b.content_type)) throw invalidField('content_type', 'not_allowed');
    if (b.size > VIDEO_MAX_BYTES) throw invalidField('size', 'out_of_range');
    const id = newId();
    await ctx.db.tx(async (tx) => {
      await store.lock(tx, listingId);
      const old = await store.video(listingId, tx);
      if (old && old.status !== 'uploading') throw invalidField('kind', 'delete_the_video_first');
      if (old) await q(tx).update(m).set({ removedAt: ctx.clock.now() }).where(eq(m.id, old.id)); // never sent, or sent and overtaken
      await q(tx).insert(m).values({ ...base, id, kind: 'video', position: 0 });
    });
    try {
      const { uploadUrl: upload_url } = await ctx.adapters.video.directUpload({ mediaId: id });
      return { media_id: id, upload_url, expires_at: addMinutes(ctx.clock.now(), 60).toISOString() };
    } catch (e) {
      await ctx.db.primary.update(m).set({ removedAt: ctx.clock.now() }).where(eq(m.id, id));
      throw e;
    }
  };

  /** The whole gallery, cover first. A photo listed for the first time has finished uploading, so its checks start. */
  const arrange = async (tx: Tx, actor: User, listingId: Uuid, wanted: { id: Uuid; room_label?: string | undefined }[]): Promise<Listing> => {
    const row = await store.lock(tx, listingId);
    await store.authorize(actor, row, 'listing.edit_content', tx, 'photos');
    assertOpen(row);
    const have = await store.photos(listingId, tx);
    const ids = new Set(wanted.map((w) => w.id));
    if (ids.size !== wanted.length) throw invalidField('photos', 'listed_twice');
    if (wanted.some((w) => !have.some((p) => p.id === w.id))) throw invalidField('photos', 'unknown_photo');
    if (have.some((p) => p.status !== 'uploading' && !ids.has(p.id))) throw invalidField('photos', 'must_list_every_photo');
    if (wanted.length > (await ctx.config.getConfig('listing.max_photos', ctx.clock.now()))) throw invalidField('photos', 'too_many');
    const before = await gallery(tx, listingId);
    for (const [position, w] of wanted.entries()) {
      const photo = have.find((p) => p.id === w.id)!;
      if (photo.status === 'uploading') await ctx.uploads.complete({ owner: photo.uploadedBy!, media_id: photo.id, purpose: PHOTO }, tx);
      await q(tx).update(m).set({ position, roomLabel: w.room_label ?? photo.roomLabel, ...(photo.status === 'uploading' ? { status: 'processing' } : {}) }).where(eq(m.id, photo.id));
    }
    await logEdit(tx, row, actor.id, 'photos', before, await gallery(tx, listingId));
    await changed(tx, row);
    return row;
  };

  /** Files behind an earlier version stay in storage: versions are evidence in cases. */
  const remove = async (tx: Tx, actor: User, listingId: Uuid, mediaId: Uuid): Promise<void> => {
    const row = await store.lock(tx, listingId);
    await store.authorize(actor, row, 'listing.edit_content', tx, 'photos');
    assertOpen(row);
    const [item] = await q(tx).select().from(m).where(mine(mediaId, listingId));
    if (!item) throw fail('NOT_FOUND');
    if (item.kind === 'photo' && item.status === 'ready') await store.assertPhotos(row, (await store.photos(listingId, tx)).filter((p) => p.status === 'ready').length - 1);
    const before = await gallery(tx, listingId);
    await q(tx).update(m).set({ removedAt: ctx.clock.now() }).where(eq(m.id, mediaId));
    await logEdit(tx, row, actor.id, 'photos', before, await gallery(tx, listingId));
    await changed(tx, row);
  };
  /** Puts an earlier gallery back. */
  const restore = async (tx: Tx, row: Listing, to: Gallery): Promise<void> => {
    const keep = [...to.photos.map((p) => p.id), ...(to.video ? [to.video] : [])];
    await q(tx).update(m).set({ removedAt: ctx.clock.now() }).where(and(eq(m.listingId, row.id), isNull(m.removedAt), ne(m.status, 'uploading'), keep.length ? sql`${m.id} <> ALL(${sql.param(keep)}::uuid[])` : undefined));
    for (const [position, p] of to.photos.entries()) await q(tx).update(m).set({ removedAt: null, position, roomLabel: p.room_label }).where(and(eq(m.id, p.id), eq(m.listingId, row.id)));
    if (to.video) {
      await q(tx).update(m).set({ removedAt: ctx.clock.now() }).where(and(eq(m.listingId, row.id), eq(m.kind, 'video'), isNull(m.removedAt), ne(m.id, to.video)));
      await q(tx).update(m).set({ removedAt: null }).where(and(eq(m.id, to.video), eq(m.listingId, row.id)));
    }
    await store.assertPhotos(row, (await store.photos(row.id, tx)).filter((p) => p.status === 'ready').length);
  };

  /** From `media.ready`. Safe to run again. */
  const photoChecked = (id: Uuid, ready: boolean, reason: string | null) => ctx.db.tx(async (tx) => {
    const [found] = await q(tx).select({ listingId: m.listingId }).from(m).where(eq(m.id, id));
    if (!found) return;
    const row = await store.lock(tx, found.listingId);
    const file = ready ? await ctx.uploads.readyFile(id, tx) : null;
    const [photo] = await q(tx).update(m).set(file ? { status: 'ready', storageKey: file.key, width: file.width, height: file.height } : { status: 'failed', failureReason: reason })
      .where(and(eq(m.id, id), eq(m.status, 'processing'))).returning();
    if (!photo) return;
    ctx.telemetry.media.inc({ kind: 'photo', result: ready ? 'ready' : (reason ?? 'failed') });
    if (!photo.removedAt) await changed(tx, row);
  });

  // ── Video callbacks ─────────────────────────────────────────
  const videoEvent = async (e: ParsedEvent, tx: Tx): Promise<void> => {
    const data = e.data as VideoEvent;
    if (!data.mediaId || (e.type !== 'video.ready' && e.type !== 'video.failed')) return;
    const [found] = await q(tx).select().from(m).where(and(eq(m.id, data.mediaId), eq(m.kind, 'video')));
    if (!found) return;
    const row = await store.lock(tx, found.listingId);
    const reason = e.type === 'video.failed' || !data.playbackUrl ? 'unreadable_video' : data.durationS === null || data.durationS > VIDEO_MAX_SECONDS ? 'too_long' : found.removedAt ? 'removed' : null;
    const before = await gallery(tx, row.id);
    const [clip] = await q(tx).update(m).set({ providerRef: data.assetRef, ...(reason ? { status: 'failed', failureReason: reason } : { status: 'ready', storageKey: data.playbackUrl!, durationS: Math.round(data.durationS!) }) })
      .where(and(eq(m.id, found.id), inArray(m.status, ['uploading', 'processing']))).returning();
    if (!clip) return;
    ctx.telemetry.media.inc({ kind: 'video', result: reason ?? 'ready' });
    if (reason && data.assetRef) await ctx.emit(tx, { type: 'video.discarded', aggregate: 'listing', aggregateId: row.id, payload: { media_id: clip.id } });
    if (clip.removedAt) return;
    await ctx.emit(tx, { type: 'media.ready', aggregate: 'listing', aggregateId: row.id, audience: [clip.uploadedBy!], payload: { media_id: clip.id, purpose: VIDEO, status: reason ? 'rejected' : 'ready', reason } });
    await logEdit(tx, row, clip.uploadedBy!, 'photos', before, await gallery(tx, row.id));
    await changed(tx, row);
  };
  const discardVideo = async (id: Uuid): Promise<void> => {
    const [clip] = await ctx.db.primary.select().from(m).where(eq(m.id, id));
    if (clip?.providerRef) await ctx.adapters.video.remove(clip.providerRef);
  };
  /** The owner's side sees failed files too, so the app can say what went wrong. */
  const all = (id: Uuid, tx?: Tx): Promise<Media[]> => ctx.db.on(tx).select().from(m).where(and(eq(m.listingId, id), isNull(m.removedAt))).orderBy(m.position, m.id);
  return { uploadUrl, arrange, remove, restore, gallery, logEdit, photoChecked, videoEvent, discardVideo, all, assertOpen };
};
export type MediaService = ReturnType<typeof createMedia>;
