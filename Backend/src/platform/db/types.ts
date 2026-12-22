import { customType } from 'drizzle-orm/pg-core';

export const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' });
export const citext = customType<{ data: string }>({ dataType: () => 'citext' });

/** Read and write points with ST_AsGeoJSON / ST_MakePoint in SQL; the raw driver value is WKB hex. */
export const geographyPoint = customType<{ data: string }>({ dataType: () => 'geography(Point)' });
export const geographyMultiPolygon = customType<{ data: string }>({ dataType: () => 'geography(MultiPolygon)' });
