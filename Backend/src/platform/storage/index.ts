import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { ObjectStorage } from '../../contracts/adapters.js';

/** Keys under public/ live in the public bucket. Everything else is private, including anything mistyped. */
export const bucketOf = (key: string): 'public' | 'private' => (key.startsWith('public/') ? 'public' : 'private');
export const assertBucket = (bucket: 'public' | 'private', key: string): void => {
  if (bucketOf(key) !== bucket) throw new Error(`key does not belong in the ${bucket} bucket`);
};

export const createS3Storage = (o: { region: string; publicBucket: string; privateBucket: string; endpoint?: string | undefined; client?: S3Client }): ObjectStorage => {
  const s3 = o.client ?? new S3Client({ region: o.region, ...(o.endpoint ? { endpoint: o.endpoint, forcePathStyle: true } : {}) });
  const Bucket = (key: string) => (bucketOf(key) === 'public' ? o.publicBucket : o.privateBucket);
  return {
    presignPut: ({ bucket, key, contentType, size, ttlSeconds }) => {
      assertBucket(bucket, key);
      // Signing the length and type makes the store refuse anything other than what was asked for.
      return getSignedUrl(s3, new PutObjectCommand({ Bucket: Bucket(key), Key: key, ContentType: contentType, ContentLength: size }),
        { expiresIn: ttlSeconds, signableHeaders: new Set(['content-type', 'content-length', 'host']) });
    },
    presignGet: ({ bucket, key, ttlSeconds }) => {
      assertBucket(bucket, key);
      return getSignedUrl(s3, new GetObjectCommand({ Bucket: Bucket(key), Key: key }), { expiresIn: ttlSeconds });
    },
    read: async (key) => {
      const r = await s3.send(new GetObjectCommand({ Bucket: Bucket(key), Key: key }));
      return Buffer.from(await r.Body!.transformToByteArray());
    },
    write: async ({ bucket, key, body, contentType }) => {
      assertBucket(bucket, key);
      await s3.send(new PutObjectCommand({ Bucket: Bucket(key), Key: key, Body: body, ContentType: contentType, ...(bucket === 'private' ? { ServerSideEncryption: 'aws:kms' as const } : {}) }));
    },
    remove: async (key) => { await s3.send(new DeleteObjectCommand({ Bucket: Bucket(key), Key: key })); },
  };
};
