import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import * as schema from './schema.js';

export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL || 'postgres://localhost:5432/free_whatsapp',
});

export const db = drizzle(pool, { schema });
export * from './schema.js';

/** Apply pending migrations from ./drizzle. Called once at startup. */
export async function runMigrations() {
  await migrate(db, { migrationsFolder: fileURLToPath(new URL('../../drizzle', import.meta.url)) });
  // A campaign still "sending" at startup was cut off by a restart.
  const { interruptCampaign } = await import('../lib/campaigns.js');
  const stuck = await db.select({ id: schema.campaigns.id }).from(schema.campaigns).where(eq(schema.campaigns.status, 'sending'));
  for (const { id } of stuck) await interruptCampaign(id, 'Interrupted by server restart');
}
