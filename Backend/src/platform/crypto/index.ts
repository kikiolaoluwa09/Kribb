import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { DecryptCommand, GenerateDataKeyCommand, KMSClient } from '@aws-sdk/client-kms';
import { hash, verify } from '@node-rs/argon2';
import { invalidField } from '../errors/index.js';

/** Wraps data keys. KMS in deployed environments, a local key in development and tests. */
export interface KeyWrapper {
  generate(): Promise<{ plain: Buffer; wrapped: Buffer }>;
  unwrap(wrapped: Buffer): Promise<Buffer>;
}

const seal = (key: Buffer, plain: Buffer, aad: Buffer): Buffer => {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv).setAAD(aad);
  const body = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]);
};
const unseal = (key: Buffer, sealed: Buffer, aad: Buffer): Buffer => {
  const d = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, 12)).setAAD(aad);
  d.setAuthTag(sealed.subarray(12, 28));
  return Buffer.concat([d.update(sealed.subarray(28)), d.final()]);
};

export const localKeyWrapper = (masterKey: Buffer, keyId: string): KeyWrapper => {
  if (masterKey.length !== 32) throw new Error('the local master key must be 32 bytes');
  const aad = Buffer.from(keyId);
  return {
    generate: async () => { const plain = randomBytes(32); return { plain, wrapped: seal(masterKey, plain, aad) }; },
    unwrap: async (wrapped) => unseal(masterKey, wrapped, aad),
  };
};
export const kmsKeyWrapper = (keyId: string, region: string): KeyWrapper => {
  const kms = new KMSClient({ region });
  return {
    generate: async () => {
      const r = await kms.send(new GenerateDataKeyCommand({ KeyId: keyId, KeySpec: 'AES_256' }));
      return { plain: Buffer.from(r.Plaintext!), wrapped: Buffer.from(r.CiphertextBlob!) };
    },
    // No KeyId here: KMS reads it from the blob, so rows written under an older key still open after rotation.
    unwrap: async (wrapped) => Buffer.from((await kms.send(new DecryptCommand({ CiphertextBlob: wrapped }))).Plaintext!),
  };
};

export interface Crypto {
  encrypt(plain: string, purpose: string): Promise<Buffer>;
  decrypt(sealed: Buffer, purpose: string): Promise<string>;
  /** Keyed lookup hash. `purpose` keeps the same input from matching across uses. */
  hmac(purpose: string, value: string): Buffer;
  encryptPhone(e164: string): Promise<{ enc: Buffer; hash: Buffer }>;
  phoneHash(e164: string): Buffer;
  decryptPhone(enc: Buffer): Promise<string>;
}

const VERSION = 1;
const DATA_KEY_USES = 1000;

/** Envelope format: version (1) | wrapped key length (2) | wrapped key | iv (12) | tag (16) | ciphertext. */
export const createCrypto = (wrapper: KeyWrapper, hmacKey: Buffer): Crypto => {
  if (hmacKey.length < 32) throw new Error('the lookup hash key must be at least 32 bytes');
  let current: Promise<{ plain: Buffer; wrapped: Buffer }> | null = null;
  let uses = 0;
  const opened = new Map<string, Buffer>();

  const dataKey = () => {
    if (!current || uses++ >= DATA_KEY_USES) {
      uses = 1;
      const pending = wrapper.generate();
      current = pending;
      pending.catch(() => { if (current === pending) current = null; });
    }
    return current;
  };
  const self: Crypto = {
    async encrypt(plain, purpose) {
      const key = await dataKey();
      const head = Buffer.alloc(3);
      head.writeUInt8(VERSION, 0);
      head.writeUInt16BE(key.wrapped.length, 1);
      return Buffer.concat([head, key.wrapped, seal(key.plain, Buffer.from(plain, 'utf8'), Buffer.from(purpose))]);
    },
    async decrypt(sealed, purpose) {
      if (sealed.readUInt8(0) !== VERSION) throw new Error('unknown envelope version');
      const end = 3 + sealed.readUInt16BE(1);
      const wrapped = sealed.subarray(3, end);
      const id = createHash('sha256').update(wrapped).digest('hex');
      let key = opened.get(id);
      if (!key) {
        key = await wrapper.unwrap(wrapped);
        if (opened.size >= 500) opened.delete(opened.keys().next().value!);
        opened.set(id, key);
      }
      return unseal(key, sealed.subarray(end), Buffer.from(purpose)).toString('utf8');
    },
    hmac: (purpose, value) => createHmac('sha256', hmacKey).update(`${purpose}\0${value}`).digest(),
    encryptPhone: async (e164) => ({ enc: await self.encrypt(toE164(e164), 'phone'), hash: self.phoneHash(e164) }),
    phoneHash: (e164) => self.hmac('phone', toE164(e164)),
    decryptPhone: (enc) => self.decrypt(enc, 'phone'),
  };
  return self;
};

/** Nigerian mobile numbers only: 0803…, 234803… or +234803…, with spaces or dashes. */
export const toE164 = (input: string): string => {
  const m = /^(?:\+?234|0)([789][01]\d{8})$/.exec(input.replace(/[\s()-]/g, ''));
  if (!m) throw invalidField('phone', 'invalid');
  return `+234${m[1]}`;
};
/** 0803 ••• 4567 */
export const maskPhone = (e164: string): string => { const l = `0${toE164(e164).slice(4)}`; return `${l.slice(0, 4)} ••• ${l.slice(-4)}`; };

export const sha256 = (value: string | Buffer): Buffer => createHash('sha256').update(value).digest();

/** Argon2id with the OWASP minimums: 19 MiB, 2 passes. */
export const hashSecret = (plain: string): Promise<string> => hash(plain, { memoryCost: 19_456, timeCost: 2, parallelism: 1 });
export const verifySecret = (hashed: string, plain: string): Promise<boolean> => verify(hashed, plain).catch(() => false);
