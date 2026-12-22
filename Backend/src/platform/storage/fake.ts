import type { ObjectStorage } from '../../contracts/adapters.js';
import { assertBucket } from './index.js';

/** In-memory storage for development and tests. `objects` stands in for what a client PUTs. */
export class FakeStorage implements ObjectStorage {
  readonly objects = new Map<string, { body: Buffer; contentType: string }>();
  async presignPut(i: { bucket: 'public' | 'private'; key: string; contentType: string; size: number; ttlSeconds: number }) {
    assertBucket(i.bucket, i.key);
    return `https://storage.fake/${i.key}?ttl=${i.ttlSeconds}&size=${i.size}&n=${crypto.randomUUID()}`;
  }
  async presignGet(i: { bucket: 'private'; key: string; ttlSeconds: number }) {
    assertBucket(i.bucket, i.key);
    return `https://storage.fake/${i.key}?ttl=${i.ttlSeconds}`;
  }
  async read(key: string) {
    const found = this.objects.get(key);
    if (!found) throw new Error('no such object');
    return found.body;
  }
  async write(i: { bucket: 'public' | 'private'; key: string; body: Buffer; contentType: string }) {
    assertBucket(i.bucket, i.key);
    this.objects.set(i.key, { body: i.body, contentType: i.contentType });
  }
  async remove(key: string) { this.objects.delete(key); }
}
