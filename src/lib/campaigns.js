import { and, eq, sql } from 'drizzle-orm';
import { campaignRecipients, campaigns, db } from '../db/index.js';

/**
 * Marks a campaign 'interrupted': its still-pending recipients become failed
 * with `reason`, and sent/failed are recounted from the recipient rows.
 */
export async function interruptCampaign(campaignId, reason) {
  await db
    .update(campaignRecipients)
    .set({ status: 'failed', error: reason })
    .where(and(eq(campaignRecipients.campaign_id, campaignId), eq(campaignRecipients.status, 'pending')));
  const [counts] = await db
    .select({
      sent: sql`count(*) filter (where ${campaignRecipients.status} = 'sent')`.mapWith(Number),
      failed: sql`count(*) filter (where ${campaignRecipients.status} = 'failed')`.mapWith(Number),
    })
    .from(campaignRecipients)
    .where(eq(campaignRecipients.campaign_id, campaignId));
  await db
    .update(campaigns)
    .set({ status: 'interrupted', sent: counts.sent, failed: counts.failed })
    .where(eq(campaigns.id, campaignId));
}
