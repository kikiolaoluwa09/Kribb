import { connect } from 'node:net';
import type { MalwareScanner, ObjectStorage } from '../../contracts/adapters.js';
import { ProviderError } from '../guard.js';

const CHUNK = 64 * 1024;

/** Streams the file to clamd. Anything but a clear answer is an error, so a file never passes by accident. */
export const createClamAv = (o: { host: string; port: number; storage: ObjectStorage }): MalwareScanner => ({
  async scan(key) {
    const body = await o.storage.read(key);
    const reply = await new Promise<string>((resolve, reject) => {
      const socket = connect(o.port, o.host);
      let answer = '';
      socket.setTimeout(9_000, () => socket.destroy(new Error('scanner timed out')));
      socket.on('error', reject).on('data', (d) => { answer += d.toString(); }).on('close', () => resolve(answer));
      socket.on('connect', () => {
        socket.write('zINSTREAM\0');
        for (let i = 0; i < body.length; i += CHUNK) {
          const part = body.subarray(i, i + CHUNK);
          const size = Buffer.alloc(4);
          size.writeUInt32BE(part.length);
          socket.write(size);
          socket.write(part);
        }
        socket.write(Buffer.alloc(4)); // a zero length ends the stream
      });
    }).catch((e: unknown) => { throw new ProviderError('scanner', 'unavailable', false, { cause: e }); });
    const text = reply.replace(/\0/g, '').trim();
    if (text === 'stream: OK') return 'clean';
    if (/^stream: .+ FOUND$/.test(text)) return 'infected';
    throw new ProviderError('scanner', 'unavailable', false);
  },
});
