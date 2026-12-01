import { Router } from 'express';
import { and, asc, eq } from 'drizzle-orm';
import { db, templates } from '../db/index.js';
import { requireAuth } from '../lib/auth.js';
import { clientFor, getConnection } from '../lib/connections.js';
import { HttpError } from '../lib/errors.js';
import { buildComponents, findTemplate, renderTemplate, sendRendered, toApiTemplate } from '../lib/templates.js';

// Mounted at /v1/whatsapp/:connectionId
export const router = Router({ mergeParams: true });
router.use(requireAuth);

// GET /templates -> { data: WhatsAppTemplate[] }
router.get('/templates', async (req, res) => {
  const conn = await getConnection(req.params.connectionId);
  const rows = await db
    .select()
    .from(templates)
    .where(eq(templates.connection_id, conn.id))
    .orderBy(asc(templates.name), asc(templates.language));
  res.json({ data: rows.map(toApiTemplate) });
});

// POST /templates { name, language, header?, body, footer?, buttons? } or { name, language, body, poll }
// Templates are stored here and usable immediately (no Meta review with Whapi).
router.post('/templates', async (req, res) => {
  const conn = await getConnection(req.params.connectionId);
  const { name, language = 'en_US', category = 'MARKETING' } = req.body ?? {};

  if (!/^[a-z0-9_]+$/.test(name || '')) {
    throw new HttpError(400, 'name must be lowercase letters, numbers and underscores');
  }
  const components = buildComponents(req.body);

  const [row] = await db
    .insert(templates)
    .values({ connection_id: conn.id, name, language, category, components })
    .onConflictDoNothing()
    .returning();
  if (!row) throw new HttpError(409, `A template "${name}" (${language}) already exists on this connection`);

  res.status(201).json(toApiTemplate(row));
});

// DELETE /templates/:name?language=en_US
router.delete('/templates/:name', async (req, res) => {
  const conn = await getConnection(req.params.connectionId);
  const rows = await db
    .delete(templates)
    .where(
      and(
        eq(templates.connection_id, conn.id),
        eq(templates.name, req.params.name),
        req.query.language ? eq(templates.language, String(req.query.language)) : undefined,
      ),
    )
    .returning({ id: templates.id });
  if (!rows.length) throw new HttpError(404, `Template "${req.params.name}" not found`);
  res.json({ deleted: rows.length });
});

// POST /send-template { to, template, language?, components?, image? }
// Sends one template message outside a campaign.
router.post('/send-template', async (req, res) => {
  const { client, conn } = await clientFor(req.params.connectionId);
  const { to, template: name, language = 'en_US', components, image } = req.body ?? {};
  if (!to || !name) throw new HttpError(400, 'to and template are required');

  const template = await findTemplate(conn.id, name, language);
  const data = await sendRendered(client, to, renderTemplate(template, { params: components, image }));
  res.json({ ok: true, wa_message_id: data.message?.id ?? null });
});
