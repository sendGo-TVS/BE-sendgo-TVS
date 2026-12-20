import express from 'express';
import cors from 'cors';
import { sql } from 'drizzle-orm';
import { db, runMigrations } from './db/index.js';
import { errorHandler, HttpError } from './lib/errors.js';
import { router as auth } from './routes/auth.js';
import { router as users } from './routes/users.js';
import { router as connections } from './routes/connections.js';
import { router as templates } from './routes/templates.js';
import { router as campaigns } from './routes/campaigns.js';
import { router as conversations } from './routes/conversations.js';
import { router as dashboard } from './routes/dashboard.js';
import { router as status } from './routes/status.js';
import { router as tags } from './routes/tags.js';
import { router as blocklist } from './routes/blocklist.js';
import { router as optout } from './routes/optout.js';

const PORT = Number(process.env.PORT || 1337);
const CORS_ORIGIN = (process.env.CORS_ORIGIN || 'http://localhost:3000').split(',').map((s) => s.trim());

const app = express();
app.use(cors({ origin: CORS_ORIGIN }));
app.use(express.json({ limit: '10mb' }));

app.get('/v1/health', async (_req, res) => {
  const ok = await db.execute(sql`SELECT 1`).then(() => true, () => false);
  res.json({ service: 'free-whatsapp-api', status: ok ? 'ok' : 'degraded', db_configured: ok });
});

app.use('/v1/auth', auth);
app.use('/v1/users', users);
app.use('/v1/connections', connections);
app.use('/v1/whatsapp/:connectionId', templates);
app.use('/v1/campaigns', campaigns);
app.use('/v1/dashboard', dashboard);
app.use('/v1/status', status);
app.use('/v1/tags', tags);
app.use('/v1/blocklist', blocklist);
app.use('/v1/optout', optout); // public: no login (before the /v1 catch-all below)
app.use('/v1', conversations); // /conversations and /media

app.use((req) => {
  throw new HttpError(404, `No route for ${req.method} ${req.path}`);
});
app.use(errorHandler);

await runMigrations();
const server = app.listen(PORT, () => {
  console.log(`API listening on http://localhost:${PORT} (CORS: ${CORS_ORIGIN.join(', ')})`);
});
// Campaigns are sent while the request waits, with pauses between numbers,
// so don't cut long requests off.
server.requestTimeout = 0;
