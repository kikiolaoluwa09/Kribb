import { migrateDatabase } from '../src/platform/db/migrate.js';

const url = process.env['MIGRATION_DATABASE_URL'];
if (!url) throw new Error('set MIGRATION_DATABASE_URL to the owner role; the app role cannot change the schema');
await migrateDatabase(url);
console.log('migrations applied');
