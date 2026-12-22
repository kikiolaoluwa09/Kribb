import { Redis } from 'ioredis';

export type { Redis };
/** BullMQ needs maxRetriesPerRequest: null on the connections its workers block on. */
export const createRedis = (url: string): Redis => new Redis(url, { maxRetriesPerRequest: null, enableReadyCheck: true });
