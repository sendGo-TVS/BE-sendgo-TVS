import { Router } from 'express';
import { desc, eq } from 'drizzle-orm';
import { db, statuses } from '../db/index.js';
import { requireAuth } from '../lib/auth.js';
import { clientFor, getConnection } from '../lib/connections.js';
import { HttpError } from '../lib/errors.js';
import { WhapiError } from '../whapi.js';

// WhatsApp Status (stories): seen by the number's contacts for 24 hours.
export const router = Router();
router.use(requireAuth);

const HEX_COLOR = /^#[0-9a-f]{6}$/i;

// GET /v1/status?connection_id= -> { statuses } (newest first)
router.get('/', async (req, res) => {
  const conn = await getConnection(req.query.connection_id);
  const rows = await db
    .select()
    .from(statuses)
    .where(eq(statuses.connection_id, conn.id))
    .orderBy(desc(statuses.created_at))
    .limit(50);
  res.json({ statuses: rows });
});

// POST /v1/status
//   { connection_id, type: 'text', caption, background_color?: '#RRGGBB', contacts?: string[] }
//   { connection_id, type: 'image', media: 'https://…', caption?, contacts?: string[] }
// `contacts` limits who sees it (e.g. just your own number to test); empty = all contacts.
router.post('/', async (req, res) => {
  const { client, conn } = await clientFor(req.body?.connection_id);
  const type = req.body?.type;
  const caption = String(req.body?.caption ?? '').trim();
  const contacts = (Array.isArray(req.body?.contacts) ? req.body.contacts : [])
    .map((n) => String(n ?? '').replace(/[\s+-]/g, ''))
    .filter(Boolean);
  if (contacts.some((n) => !/^\d{9,15}$/.test(n))) throw new HttpError(400, 'contacts must be phone numbers with country code');
  const audience = contacts.length ? { contacts } : {};

  let row;
  if (type === 'text') {
    if (!caption) throw new HttpError(400, 'caption is required for a text status');
    const color = req.body?.background_color || '#25D366';
    if (!HEX_COLOR.test(color)) throw new HttpError(400, 'background_color must look like #RRGGBB');

    // Whapi wants ARGB, so add full opacity.
    const data = await client
      .postTextStory({ caption, background_color: `#FF${color.slice(1)}`, caption_color: '#FFFFFFFF', ...audience })
      .catch(toHttp);
    row = { type, caption, background_color: color, wa_message_id: data.message?.id ?? null };
  } else if (type === 'image') {
    const media = String(req.body?.media ?? '').trim();
    if (!/^https?:\/\//i.test(media)) throw new HttpError(400, 'media must be a public image URL');

    const data = await client.postMediaStory({ media, ...(caption && { caption }), ...audience }).catch(toHttp);
    row = { type, caption: caption || null, media_url: media, wa_message_id: data.message?.id ?? null };
  } else {
    throw new HttpError(400, 'type must be "text" or "image"');
  }

  const [saved] = await db
    .insert(statuses)
    .values({ ...row, connection_id: conn.id, created_by: req.user.id, audience: contacts.length ? contacts : null })
    .returning();
  res.status(201).json(saved);
});

function toHttp(err) {
  throw err instanceof WhapiError ? new HttpError(502, `Whapi: ${err.message}`, JSON.stringify(err.data)) : err;
}
