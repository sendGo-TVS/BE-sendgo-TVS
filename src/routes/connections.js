import { Router } from 'express';
import { asc, eq, sql } from 'drizzle-orm';
import { connections, db } from '../db/index.js';
import { requireAdmin, requireAuth } from '../lib/auth.js';
import { getConnection, linkUserConnection } from '../lib/connections.js';
import { HttpError } from '../lib/errors.js';
import { whapi, WhapiError } from '../whapi.js';

export const router = Router();
router.use(requireAuth);

// POST /v1/connections { access_token, label? } -> connection
// access_token is a Whapi channel token. The phone number and channel id are
// read from Whapi, so re-saving the same channel updates it (upsert by channel).
router.post('/', async (req, res) => {
  const token = String(req.body?.access_token ?? '').trim();
  if (!token) throw new HttpError(400, 'access_token (your Whapi channel token) is required');

  let health;
  try {
    health = await whapi(token).health();
  } catch (err) {
    if (err instanceof WhapiError && [401, 403, 404].includes(err.status)) throw new HttpError(400, 'Whapi rejected this token');
    throw new HttpError(502, `Could not reach Whapi: ${err.message}`);
  }

  const channelId = health.channel_id;
  const phone = health.user?.id;
  if (!channelId || !phone) {
    throw new HttpError(
      400,
      `This Whapi channel isn't linked to a WhatsApp number yet (status: ${health.status?.text ?? 'unknown'}). Scan the QR code in the Whapi dashboard first.`,
    );
  }

  const label = String(req.body?.label ?? '').trim() || null;
  const [conn] = await db
    .insert(connections)
    .values({ phone_number: phone, phone_number_id: channelId, access_token: token, label })
    .onConflictDoUpdate({
      target: connections.phone_number_id,
      set: {
        phone_number: phone,
        access_token: token,
        label: sql`COALESCE(excluded.label, ${connections.label})`,
      },
    })
    .returning();

  // The creator can use it straight away.
  await linkUserConnection(req.user.id, conn.id);

  res.json({ ...conn, status: health.status?.text ?? null });
});

// GET /v1/connections -> { connections } (admin only)
// Every connection, for picking which ones to link to a user. Tokens are left out.
router.get('/', requireAdmin, async (_req, res) => {
  const rows = await db
    .select({
      id: connections.id,
      phone_number: connections.phone_number,
      phone_number_id: connections.phone_number_id,
      label: connections.label,
      created_at: connections.created_at,
    })
    .from(connections)
    .orderBy(asc(connections.id));
  res.json({ connections: rows });
});

// GET /v1/connections/:id/status -> live Whapi channel status
router.get('/:id/status', async (req, res) => {
  const conn = await getConnection(req.params.id, 'id');
  try {
    const health = await whapi(conn.access_token).health();
    res.json({ id: conn.id, status: health.status?.text ?? 'unknown', phone_number: health.user?.id ?? conn.phone_number });
  } catch (err) {
    throw new HttpError(502, `Could not reach Whapi: ${err.message}`);
  }
});

// DELETE /v1/connections/:id -> { deleted } (admin only)
// Permanently deletes the connection for everyone. The database also removes its
// templates, campaigns (and recipients), statuses, tags, block list and user links.
// A campaign still sending stops at its next recipient.
router.delete('/:id', requireAdmin, async (req, res) => {
  const conn = await getConnection(req.params.id, 'id');
  await db.delete(connections).where(eq(connections.id, conn.id));
  res.json({ deleted: conn.id });
});
