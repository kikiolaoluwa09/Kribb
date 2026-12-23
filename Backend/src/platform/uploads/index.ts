import { and, eq, inArray } from 'drizzle-orm';
import { fileTypeFromBuffer } from 'file-type';
import decodeHeic from 'heic-decode';
import sharp from 'sharp';
import type { MalwareScanner, ObjectStorage } from '../../contracts/adapters.js';
import type { Tx, Uuid } from '../../contracts/index.js';
import { q, schema, type Db } from '../db/index.js';
import { fail, invalidField } from '../errors/index.js';
import type { Emit } from '../events/index.js';
import { newId } from '../ids.js';
import { addMinutes, type Clock } from '../time/index.js';

export interface UploadPurpose {
  contentTypes: readonly string[]; maxBytes: number; bucket: 'public' | 'private';
  /** Store the picture only as WebP copies, one per size of its long edge. The storage key is then a prefix: see variantKey(). */
  image?: { minLongEdge: number; sizes: readonly number[] };
}
export interface ReadyFile { key: string; width: number | null; height: number | null }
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
  /** The same, with the size of a picture. */
  readyFile(mediaId: Uuid, tx?: Tx): Promise<ReadyFile>;
  /** Where each file has got to. One that doesn't exist is left out. */
  states(mediaIds: Uuid[], tx?: Tx): Promise<Map<Uuid, { status: 'requested' | 'processing' | 'ready' | 'rejected'; contentType: string }>>;
  /** Short-lived link to a private file. The caller must have authorised the viewer. */
  readUrl(mediaId: Uuid): Promise<string>;
}

const URL_MINUTES = 15;
const t = schema.uploads;
const EXTENSION: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic', 'application/pdf': 'pdf', 'video/mp4': 'mp4' };
export const variantKey = (key: string, size: number): string => `${key}_${size}.webp`;
const MAX_PIXELS = 100_000_000;

/** sharp's build has no HEIC decoder, so those are decoded here first. The result is already upright. */
const openImage = async (bytes: Buffer, mime: string) => {
  if (mime !== 'image/heic') return sharp(bytes, { limitInputPixels: MAX_PIXELS });
  const pictures = await decodeHeic.all({ buffer: bytes });
  try {
    const first = pictures[0];
    if (!first || first.width * first.height > MAX_PIXELS) throw new Error('unusable image');
    const { data, width, height } = await first.decode();
    return sharp(Buffer.from(data.buffer, data.byteOffset, data.byteLength), { raw: { width, height, channels: 4 }, limitInputPixels: MAX_PIXELS });
  } finally { pictures.dispose(); }
};
/** WebP copies made from the pixels alone, so no EXIF, GPS or appended data survives. */
const makeVariants = async (bytes: Buffer, mime: string, sizes: readonly number[]) => {
  const image = await openImage(bytes, mime);
  const { width, height, orientation = 1 } = await image.metadata();
  const largest = Math.max(...sizes);
  // rotate() applies the EXIF orientation. One shrunken copy feeds the rest, so a large photo is decoded once.
  const small = await image.rotate().resize({ width: largest, height: largest, fit: 'inside', withoutEnlargement: true }).flatten({ background: '#fff' }).raw().toBuffer({ resolveWithObject: true });
  const raw = { width: small.info.width, height: small.info.height, channels: small.info.channels };
  const copies = await Promise.all(sizes.map(async (size) => ({ size, body: await sharp(small.data, { raw }).resize({ width: size, height: size, fit: 'inside', withoutEnlargement: true }).webp({ quality: 78 }).toBuffer() })));
  return { copies, ...(orientation >= 5 ? { width: height, height: width } : { width, height }) };
};
/** Where the client's bytes land. Never readable by anyone. */
export const incomingKey = (id: Uuid): string => `incoming/${id}`;

export const createUploads = (d: { db: Db; clock: Clock; storage: ObjectStorage; scanner: MalwareScanner; emit: Emit }): UploadService => {
  const purposes = new Map<string, UploadPurpose>();
  const settle = (id: Uuid, result: { key: string; width?: number; height?: number } | { reason: string }) => d.db.tx(async (tx) => {
    const set = 'key' in result ? { status: 'ready', storageKey: result.key, width: result.width ?? null, height: result.height ?? null } : { status: 'rejected', rejectReason: result.reason };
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
      if ((await fileTypeFromBuffer(bytes))?.mime.replace('image/heif', 'image/heic') !== row.contentType) return reject('wrong_type');

      // The upload URL can still overwrite incoming/, so scan and keep a copy the client can't touch.
      const scanKey = `scanning/${id}`;
      await d.storage.write({ bucket: 'private', key: scanKey, body: bytes, contentType: row.contentType });
      const verdict = await d.scanner.scan(scanKey).finally(() => d.storage.remove(scanKey));
      if (verdict !== 'clean') return reject('unsafe_file');

      if (purpose.image) {
        const made = await makeVariants(bytes, row.contentType, purpose.image.sizes).catch(() => null);
        if (!made) return reject('unreadable_image');
        if (Math.max(made.width, made.height) < purpose.image.minLongEdge) return reject('too_small');
        const base = `${purpose.bucket === 'public' ? 'public/' : ''}${row.purpose}/${id}`;
        await Promise.all(made.copies.map((c) => d.storage.write({ bucket: purpose.bucket, key: variantKey(base, c.size), body: c.body, contentType: 'image/webp' })));
        await settle(id, { key: base, width: made.width, height: made.height });
        return d.storage.remove(incomingKey(id));
      }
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
    readyKey: async (id, tx) => (await service.readyFile(id, tx)).key,
    async readyFile(id, tx) {
      const [row] = await d.db.on(tx).select().from(t).where(and(eq(t.id, id), eq(t.status, 'ready')));
      if (!row?.storageKey) throw fail('NOT_FOUND');
      return { key: row.storageKey, width: row.width, height: row.height };
    },
    async states(ids, tx) {
      const rows = ids.length === 0 ? [] : await d.db.on(tx).select({ id: t.id, status: t.status, contentType: t.contentType }).from(t).where(inArray(t.id, ids));
      return new Map(rows.map((r) => [r.id, { status: r.status as 'ready', contentType: r.contentType }]));
    },
    async readUrl(id) {
      return d.storage.presignGet({ bucket: 'private', key: await service.readyKey(id), ttlSeconds: 300 });
    },
  };
  return service;
};
