import { and, eq, inArray } from 'drizzle-orm';
import { fileTypeFromBuffer } from 'file-type';
import sharp from 'sharp';
import type { MalwareScanner, ObjectStorage } from '../../contracts/adapters.js';
import type { Tx, Uuid } from '../../contracts/index.js';
import { q, schema, type Db } from '../db/index.js';
import { fail, invalidField } from '../errors/index.js';
import type { Emit } from '../events/index.js';
import { newId } from '../ids.js';
import { addMinutes, type Clock } from '../time/index.js';

export interface UploadPurpose { contentTypes: readonly string[]; maxBytes: number; bucket: 'public' | 'private' }
export interface UploadUrl { media_id: Uuid; upload_url: string; expires_at: string }
export interface UploadService {
  /** Owning modules call this once per purpose, at start-up. */
  registerPurpose(name: string, purpose: UploadPurpose): void;
  /** Pass `media_id` to get a fresh URL for an upload that expired or was rejected. */
  requestUrl(i: { owner: Uuid; purpose: string; content_type: string; size: number; media_id?: Uuid }): Promise<UploadUrl>;
  /** The app says the PUT finished. Starts the checks. */
  complete(i: { owner: Uuid; media_id: Uuid; purpose?: string }, tx: Tx): Promise<void>;
  /** The media job. Safe to run again. */
  process(mediaId: Uuid): Promise<void>;
  /** The storage key of a file that passed every check; NOT_FOUND until then. */
  readyKey(mediaId: Uuid, tx?: Tx): Promise<string>;
  /** Short-lived link to a private file. The caller must have authorised the viewer. */
  readUrl(mediaId: Uuid): Promise<string>;
}

const URL_MINUTES = 15;
const t = schema.uploads;
const EXTENSION: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'application/pdf': 'pdf', 'video/mp4': 'mp4' };
/** Where the client's bytes land. Never readable by anyone. */
export const incomingKey = (id: Uuid): string => `incoming/${id}`;

export const createUploads = (d: { db: Db; clock: Clock; storage: ObjectStorage; scanner: MalwareScanner; emit: Emit }): UploadService => {
  const purposes = new Map<string, UploadPurpose>();
  const settle = (id: Uuid, result: { key: string } | { reason: string }) => d.db.tx(async (tx) => {
    const set = 'key' in result ? { status: 'ready', storageKey: result.key } : { status: 'rejected', rejectReason: result.reason };
    const [row] = await q(tx).update(t).set({ ...set, processedAt: d.clock.now() }).where(and(eq(t.id, id), eq(t.status, 'processing'))).returning();
    if (!row) return;
    await d.emit(tx, {
      type: 'media.ready', aggregate: 'upload', aggregateId: id, audience: [row.ownerId],
      payload: { media_id: id, purpose: row.purpose, status: 'key' in result ? 'ready' : 'rejected', reason: 'reason' in result ? result.reason : null },
    });
  });
  const service: UploadService = {
    registerPurpose(name, purpose) {
      if (purposes.has(name)) throw new Error(`upload purpose ${name} is already registered`);
      const unknown = purpose.contentTypes.find((c) => !EXTENSION[c]);
      if (unknown) throw new Error(`no file check for ${unknown}`);
      purposes.set(name, purpose);
    },
    async requestUrl(i) {
      const purpose = purposes.get(i.purpose);
      if (!purpose) throw invalidField('purpose', 'unknown');
      if (!purpose.contentTypes.includes(i.content_type)) throw invalidField('content_type', 'not_allowed');
      if (!Number.isSafeInteger(i.size) || i.size <= 0 || i.size > purpose.maxBytes) throw invalidField('size', 'out_of_range');
      let id = i.media_id;
      if (id) {
        const rows = await d.db.primary.update(t).set({ status: 'requested', contentType: i.content_type, sizeBytes: i.size, rejectReason: null })
          .where(and(eq(t.id, id), eq(t.ownerId, i.owner), eq(t.purpose, i.purpose), inArray(t.status, ['requested', 'rejected']))).returning({ id: t.id });
        if (rows.length === 0) throw fail('NOT_FOUND');
      } else {
        id = newId();
        await d.db.primary.insert(t).values({ id, ownerId: i.owner, purpose: i.purpose, contentType: i.content_type, sizeBytes: i.size, status: 'requested', createdAt: d.clock.now() });
      }
      const upload_url = await d.storage.presignPut({ bucket: 'private', key: incomingKey(id), contentType: i.content_type, size: i.size, ttlSeconds: URL_MINUTES * 60 });
      return { media_id: id, upload_url, expires_at: addMinutes(d.clock.now(), URL_MINUTES).toISOString() };
    },
    async complete(i, tx) {
      const rows = await q(tx).update(t).set({ status: 'processing' })
        .where(and(eq(t.id, i.media_id), eq(t.ownerId, i.owner), eq(t.status, 'requested'), i.purpose ? eq(t.purpose, i.purpose) : undefined)).returning({ purpose: t.purpose });
      if (rows[0]) {
        await d.emit(tx, { type: 'upload.received', aggregate: 'upload', aggregateId: i.media_id, payload: { media_id: i.media_id, purpose: rows[0].purpose } });
        return;
      }
      const [row] = await q(tx).select({ id: t.id }).from(t).where(and(eq(t.id, i.media_id), eq(t.ownerId, i.owner), i.purpose ? eq(t.purpose, i.purpose) : undefined));
      if (!row) throw fail('NOT_FOUND'); // otherwise it is a repeat call, already under way
    },
    async process(id) {
      const [row] = await d.db.primary.select().from(t).where(eq(t.id, id));
      if (!row || row.status !== 'processing') return;
      const purpose = purposes.get(row.purpose);
      if (!purpose) throw new Error(`upload purpose ${row.purpose} is not registered`);
      const bytes = await d.storage.read(incomingKey(id)).catch(() => null);
      if (!bytes) return settle(id, { reason: 'missing' });
      const reject = async (reason: string) => { await settle(id, { reason }); await d.storage.remove(incomingKey(id)); };
      if (bytes.length !== row.sizeBytes || bytes.length > purpose.maxBytes) return reject('wrong_size');
      if ((await fileTypeFromBuffer(bytes))?.mime !== row.contentType) return reject('wrong_type');

      // The upload URL can still overwrite incoming/, so scan and keep a copy the client can't touch.
      const scanKey = `scanning/${id}`;
      await d.storage.write({ bucket: 'private', key: scanKey, body: bytes, contentType: row.contentType });
      const verdict = await d.scanner.scan(scanKey).finally(() => d.storage.remove(scanKey));
      if (verdict !== 'clean') return reject('unsafe_file');

      let body: Buffer = bytes;
      if (row.contentType.startsWith('image/')) {
        // Re-encoding drops EXIF, GPS and anything hidden after the image. rotate() applies the orientation first.
        const clean = await sharp(bytes, { limitInputPixels: 100_000_000 }).rotate().toBuffer().catch(() => null);
        if (!clean) return reject('unreadable_image');
        body = clean;
      }
      const key = `${purpose.bucket === 'public' ? 'public/' : ''}${row.purpose}/${id}.${EXTENSION[row.contentType]}`;
      await d.storage.write({ bucket: purpose.bucket, key, body, contentType: row.contentType });
      await settle(id, { key });
      await d.storage.remove(incomingKey(id));
    },
    async readyKey(id, tx) {
      const [row] = await d.db.on(tx).select().from(t).where(and(eq(t.id, id), eq(t.status, 'ready')));
      if (!row?.storageKey) throw fail('NOT_FOUND');
      return row.storageKey;
    },
    async readUrl(id) {
      return d.storage.presignGet({ bucket: 'private', key: await service.readyKey(id), ttlSeconds: 300 });
    },
  };
  return service;
};
