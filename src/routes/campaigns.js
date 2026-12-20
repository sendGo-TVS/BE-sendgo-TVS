import { Router } from 'express';
import { asc, desc, eq, inArray } from 'drizzle-orm';
import { campaignRecipients, campaigns, db } from '../db/index.js';
import { requireAuth } from '../lib/auth.js';
import { findBlocked } from '../lib/blocklist.js';
import { interruptCampaign } from '../lib/campaigns.js';
import { newOptOutToken, normalizeOptOutText, OPTOUT_PLACEHOLDER, optOutLink, withOptOut } from '../lib/optout.js';
import { clientFor } from '../lib/connections.js';
import { HttpError, toId } from '../lib/errors.js';
import { findTemplate, renderTemplate, sendRendered } from '../lib/templates.js';

export const router = Router();
router.use(requireAuth);

// Random pause between recipients so the number looks less like a spam bot.
const MIN_DELAY = Number(process.env.SEND_DELAY_MIN_MS ?? 2000);
const MAX_DELAY = Number(process.env.SEND_DELAY_MAX_MS ?? 5000);
const pause = () => new Promise((r) => setTimeout(r, MIN_DELAY + Math.random() * Math.max(0, MAX_DELAY - MIN_DELAY)));

// POST /v1/campaigns { name, connection_id, template, language, image?, optout_text?, to: string[] }
// -> 202 { campaign, recipients }. Sends one by one in the background.
// Numbers in the connection's block list are recorded as 'blocked' and never sent.
// optout_text (must contain {link}) is added to each message with that recipient's own opt-out link.
router.post('/', async (req, res) => {
  const { name, template: templateName, language = 'en_US', image } = req.body ?? {};
  if (!name?.trim()) throw new HttpError(400, 'name is required');
  if (!templateName) throw new HttpError(400, 'template is required');

  const to = [...new Set((Array.isArray(req.body?.to) ? req.body.to : [req.body?.to]).map((n) => String(n ?? '').trim()).filter(Boolean))];
  if (!to.length) throw new HttpError(400, 'to must contain at least one number');

  const { conn, client } = await clientFor(req.body?.connection_id);
  const template = await findTemplate(conn.id, templateName, language);
  const message = renderTemplate(template, { image: image?.trim() || undefined });
  const optoutText = normalizeOptOutText(req.body?.optout_text);

  const phoneKey = (n) => n.replace(/[\s\-()]/g, '').replace(/^\+/, '');
  const blockedSet = await findBlocked(conn.id, to.map(phoneKey));
  const isBlocked = (n) => blockedSet.has(phoneKey(n));
  const blockedCount = to.filter(isBlocked).length;

  const { campaign, recipients } = await db.transaction(async (tx) => {
    const [campaign] = await tx
      .insert(campaigns)
      .values({
        name: name.trim(),
        connection_id: conn.id,
        created_by: req.user.id,
        template: template.name,
        language: template.language,
        total: to.length,
        blocked: blockedCount,
        optout_text: optoutText,
      })
      .returning();
    const recipients = await tx
      .insert(campaignRecipients)
      .values(
        to.map((phone_number) =>
          isBlocked(phone_number)
            ? { campaign_id: campaign.id, phone_number, status: 'blocked', error: 'Number is in the block list' }
            : { campaign_id: campaign.id, phone_number, optout_token: optoutText ? newOptOutToken() : null },
        ),
      )
      .returning({
        id: campaignRecipients.id,
        phone_number: campaignRecipients.phone_number,
        status: campaignRecipients.status,
        error: campaignRecipients.error,
        optout_token: campaignRecipients.optout_token,
      });
    return { campaign, recipients };
  });

  // Reply right away (202) so big campaigns never time out the request; sending
  // continues in the background. Poll GET /v1/campaigns/:id for progress.
  res.status(202).json({ campaign, recipients: recipients.map(({ optout_token, ...r }) => r) });

  // Each recipient gets their own message when there is an opt-out link in it.
  const messageFor = (r) =>
    r.optout_token ? withOptOut(message, optoutText.replaceAll(OPTOUT_PLACEHOLDER, optOutLink(r.optout_token))) : message;
  const toSend = recipients.filter((r) => r.status === 'pending');
  dispatchCampaign(campaign.id, client, messageFor, toSend).catch((err) =>
    console.error(`Campaign #${campaign.id} dispatch error:`, err),
  );
});

/** Sends to each recipient in turn, recording each result and the campaign's progress. */
async function dispatchCampaign(campaignId, client, messageFor, recipients) {
  let sent = 0;
  let failed = 0;
  try {
    for (const [i, r] of recipients.entries()) {
      if (i > 0) await pause();
      let update;
      try {
        const message = messageFor(r);
        const data = await sendRendered(client, r.phone_number, message);
        update = { status: 'sent', wa_message_id: data.message?.id ?? null };
        sent += 1;
        // Polls can't hold extra text: the opt-out line follows as its own message.
        if (message.after) {
          await client.sendText(r.phone_number, message.after).catch((err) =>
            console.warn(`Campaign #${campaignId}: opt-out line not sent to ${r.phone_number}: ${err.message}`),
          );
        }
      } catch (err) {
        update = { status: 'failed', error: err.message };
        failed += 1;
      }
      await db.update(campaignRecipients).set(update).where(eq(campaignRecipients.id, r.id));
      const [stillThere] = await db
        .update(campaigns)
        .set({ sent, failed })
        .where(eq(campaigns.id, campaignId))
        .returning({ id: campaigns.id });
      if (!stillThere) return; // deleted while sending: stop
    }
    await db
      .update(campaigns)
      // Nothing failed (e.g. every number was blocked) still counts as completed.
      .set({ status: sent || !failed ? 'completed' : 'failed' })
      .where(eq(campaigns.id, campaignId));
  } catch (err) {
    // A DB write failed mid-send: don't leave the campaign stuck on 'sending'.
    await interruptCampaign(campaignId, `Sending stopped: ${err.message}`).catch(() => {});
    throw err;
  }
}

// GET /v1/campaigns -> { campaigns }
router.get('/', async (_req, res) => {
  res.json({ campaigns: await db.select().from(campaigns).orderBy(desc(campaigns.created_at), desc(campaigns.id)) });
});

// GET /v1/campaigns/:id -> campaign + recipients
router.get('/:id', async (req, res) => {
  const [campaign] = await db.select().from(campaigns).where(eq(campaigns.id, toId(req.params.id)));
  if (!campaign) throw new HttpError(404, `Campaign #${req.params.id} not found`);
  const recipients = await db
    .select()
    .from(campaignRecipients)
    .where(eq(campaignRecipients.campaign_id, campaign.id))
    .orderBy(asc(campaignRecipients.id));
  // Opt-out codes stay private: anyone holding one can opt that number out.
  res.json({ ...campaign, recipients: recipients.map(({ optout_token, ...r }) => r) });
});

// DELETE /v1/campaigns/:id
router.delete('/:id', async (req, res) => {
  const [row] = await db.delete(campaigns).where(eq(campaigns.id, toId(req.params.id))).returning({ id: campaigns.id });
  if (!row) throw new HttpError(404, `Campaign #${req.params.id} not found`);
  res.json({ deleted: row.id });
});

// DELETE /v1/campaigns { ids } -> { requested, deleted_count, deleted }
router.delete('/', async (req, res) => {
  const ids = req.body?.ids;
  if (!Array.isArray(ids) || !ids.length) throw new HttpError(400, 'ids must be a non-empty array');
  const numeric = ids.map((id) => toId(id, 'ids[]'));

  const rows = await db.delete(campaigns).where(inArray(campaigns.id, numeric)).returning({ id: campaigns.id });
  res.json({ requested: numeric.length, deleted_count: rows.length, deleted: rows.map((r) => String(r.id)) });
});
