import { Router } from 'express';
import { eq } from 'drizzle-orm';
import { blockedNumbers, campaignRecipients, campaigns, connections, db } from '../db/index.js';
import { findBlocked } from '../lib/blocklist.js';
import { HttpError } from '../lib/errors.js';

// Public (no login): the page a recipient opens from the opt-out link in a
// campaign message. The random token identifies the recipient and connection.
export const router = Router();

const TOKEN_RE = /^[A-Za-z0-9_-]{8,64}$/;

async function lookup(token) {
  if (!TOKEN_RE.test(String(token ?? ''))) throw new HttpError(404, 'This link is not valid');
  const [row] = await db
    .select({
      phone_number: campaignRecipients.phone_number,
      account_id: campaigns.connection_id,
      label: connections.label,
      connection_phone: connections.phone_number,
    })
    .from(campaignRecipients)
    .innerJoin(campaigns, eq(campaigns.id, campaignRecipients.campaign_id))
    .innerJoin(connections, eq(connections.id, campaigns.connection_id))
    .where(eq(campaignRecipients.optout_token, token));
  if (!row) throw new HttpError(404, 'This link is not valid or has expired');
  return row;
}

const phoneKey = (n) => n.replace(/[\s\-()]/g, '').replace(/^\+/, '');
// Show only the last digits, so a forwarded link doesn't reveal the whole number.
const mask = (n) => `•••• ${phoneKey(n).slice(-4)}`;

// GET /v1/optout/:token -> { sender, phone_number (masked), opted_out }
router.get('/:token', async (req, res) => {
  const r = await lookup(req.params.token);
  const blocked = await findBlocked(r.account_id, [phoneKey(r.phone_number)]);
  res.json({
    sender: r.label || r.connection_phone,
    phone_number: mask(r.phone_number),
    opted_out: blocked.size > 0,
  });
});

// POST /v1/optout/:token -> { opted_out: true }. Adds the number to the
// connection's block list; doing it again is harmless.
router.post('/:token', async (req, res) => {
  const r = await lookup(req.params.token);
  await db
    .insert(blockedNumbers)
    .values({ account_id: r.account_id, phone_number: phoneKey(r.phone_number), reason: 'Opted out via campaign link' })
    .onConflictDoNothing();
  res.json({ opted_out: true });
});
