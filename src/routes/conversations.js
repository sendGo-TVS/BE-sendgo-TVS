import { Router } from 'express';
import { Readable } from 'node:stream';
import { requireAuth } from '../lib/auth.js';
import { assertUserConnection, clientFor } from '../lib/connections.js';
import { HttpError } from '../lib/errors.js';
import { assertInScope, inboxScope, phoneKey } from '../lib/userTags.js';
import { whapi, WhapiError } from '../whapi.js';

// The inbox reads chats live from Whapi, so no webhook or public URL is needed.
export const router = Router();

// "94771234567" -> "94771234567@s.whatsapp.net"; group/other ids pass through.
const toChatId = (number) => (number.includes('@') ? number : `${number}@s.whatsapp.net`);
const fromChatId = (id) => id.replace(/@s\.whatsapp\.net$/, '');
const iso = (seconds) => (seconds ? new Date(seconds * 1000).toISOString() : null);

// Message types that are not chat bubbles (reactions, edits, system notices).
const HIDDEN_TYPES = new Set(['action', 'system', 'revoked', 'call_log', 'e2e_notification']);

function messageBody(m) {
  if (m.type === 'action' && m.action?.type === 'reaction') return `Reacted ${m.action.emoji}`;
  return (
    m.text?.body ??
    m.image?.caption ??
    m.video?.caption ??
    m.link_preview?.body ??
    m.document?.caption ??
    m.document?.filename ??
    m.location?.name ??
    null
  );
}

// Images carry a direct `link` once Whapi has stored them; otherwise fall back
// to the media proxy by id.
function messageMedia(m) {
  const media = m.image || m.sticker;
  if (!media) return { media_url: null, media_id: null };
  return media.link ? { media_url: media.link, media_id: null } : { media_url: null, media_id: media.id ?? null };
}

function toThreadMessage(m) {
  return {
    id: m.id,
    direction: m.from_me ? 'outbound' : 'inbound',
    body: messageBody(m),
    ...messageMedia(m),
    received_at: iso(m.timestamp),
    type: m.type,
    status: m.status ?? null,
  };
}

/**
 * The caller's connection and Whapi client, after checking they are linked to it,
 * plus their inbox scope (null = all chats, else the numbers in their tags).
 */
async function inboxAccess(req, connectionId) {
  if (connectionId === undefined || connectionId === null || connectionId === '') {
    throw new HttpError(400, 'connection_id is required');
  }
  const conn = await assertUserConnection(req.user.id, connectionId, req.user.role);
  return { client: whapi(conn.access_token), scope: await inboxScope(req.user, conn.id) };
}

const wrapWhapi = (err) =>
  err instanceof WhapiError ? new HttpError(502, `Whapi: ${err.message}`, JSON.stringify(err.data)) : err;

// GET /v1/conversations?connection_id= -> { conversations, restricted, tag_numbers }
// Non-admins see only chats whose number is in one of their tags (none without tags).
router.get('/conversations', requireAuth, async (req, res) => {
  const { client, scope } = await inboxAccess(req, req.query.connection_id);
  const { chats = [] } = await client.chats(100).catch((e) => Promise.reject(wrapWhapi(e)));

  const conversations = chats
    .filter((c) => c.type === 'contact' || c.type === 'group')
    .filter((c) => !scope || (c.type === 'contact' && scope.has(phoneKey(c.id))))
    .map((c) => {
      const last = c.last_message ?? {};
      const media = last.image || last.sticker;
      return {
        from_number: fromChatId(c.id),
        contact_name: c.name ?? (!last.from_me ? last.from_name : null) ?? null,
        last_body: messageBody(last),
        last_direction: last.from_me ? 'outbound' : 'inbound',
        last_type: last.type ?? null,
        last_media_url: media?.link ?? null,
        last_media_id: media && !media.link ? media.id ?? null : null,
        last_at: iso(last.timestamp ?? c.timestamp),
      };
    })
    .sort((a, b) => (b.last_at ?? '').localeCompare(a.last_at ?? ''));

  res.json({ conversations, restricted: !!scope, tag_numbers: scope ? scope.size : null });
});

// GET /v1/conversations/:number?connection_id= -> { number, reply_window, messages }
router.get('/conversations/:number', requireAuth, async (req, res) => {
  const { client, scope } = await inboxAccess(req, req.query.connection_id);
  assertInScope(scope, req.params.number);
  const { messages = [] } = await client
    .messages(toChatId(req.params.number), 100)
    .catch((e) => Promise.reject(wrapWhapi(e)));

  res.json({
    number: req.params.number,
    // A personal number has no 24-hour rule, so replies are always allowed.
    reply_window: { open: true },
    messages: messages
      .filter((m) => !HIDDEN_TYPES.has(m.type))
      .sort((a, b) => a.timestamp - b.timestamp)
      .map(toThreadMessage),
  });
});

// POST /v1/conversations/:number/reply { connection_id, text?, image? }
router.post('/conversations/:number/reply', requireAuth, async (req, res) => {
  const { client, scope } = await inboxAccess(req, req.body?.connection_id);
  assertInScope(scope, req.params.number);
  const text = String(req.body?.text ?? '').trim();
  const image = String(req.body?.image ?? '').trim();
  if (!text && !image) throw new HttpError(400, 'text or image is required');

  const to = toChatId(req.params.number);
  const data = await (image ? client.sendImage(to, image, text) : client.sendText(to, text)).catch((e) =>
    Promise.reject(wrapWhapi(e)),
  );
  res.json({ ok: true, wa_message_id: data.message?.id ?? null });
});

// GET /v1/media/:id?connection_id= -> the media file.
// No auth: the frontend loads it straight into an <img>, which can't send a
// Bearer token. Media ids are long random strings.
router.get('/media/:id', async (req, res) => {
  const { client } = await clientFor(req.query.connection_id);
  const upstream = await client.media(req.params.id).catch((e) => Promise.reject(wrapWhapi(e)));

  res.set('Content-Type', upstream.headers.get('content-type') || 'application/octet-stream');
  res.set('Cache-Control', 'private, max-age=86400');
  Readable.fromWeb(upstream.body).pipe(res);
});
