import type { MalwareScanner, ObjectStorage } from '../../contracts/adapters.js';

/** Flags the EICAR test string, like a real scanner does. */
export class FakeScanner implements MalwareScanner {
  constructor(private readonly storage: ObjectStorage) {}
  async scan(key: string) { return (await this.storage.read(key)).includes('EICAR-STANDARD-ANTIVIRUS-TEST-FILE') ? 'infected' as const : 'clean' as const; }
}
