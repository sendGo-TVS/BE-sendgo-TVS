import { Router } from 'express';
import { count, desc, gte, sql } from 'drizzle-orm';
import { campaignRecipients, campaigns, connections, db, users } from '../db/index.js';
import { requireAuth } from '../lib/auth.js';

export const router = Router();
router.use(requireAuth);

const countWhere = (cond) => sql`count(*) FILTER (WHERE ${cond})`.mapWith(Number);
const sumInt = (col) => sql`coalesce(sum(${col}), 0)`.mapWith(Number);

// GET /v1/dashboard?days=30
// Users and connections are all-time; campaign and message stats cover the range.
router.get('/', async (req, res) => {
  const days = Math.min(365, Math.max(1, Number.parseInt(req.query.days, 10) || 30));
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const r = campaignRecipients;

  const [[userCount], [connectionCount], [campaignCount], [recipients], daily, templates, recent] = await Promise.all([
    db.select({ n: count() }).from(users),
    db.select({ n: count() }).from(connections),
    db.select({ n: count() }).from(campaigns).where(gte(campaigns.created_at, since)),
    db
      .select({
        total: count(),
        sent: countWhere(sql`${r.status} = 'sent'`),
        failed: countWhere(sql`${r.status} = 'failed'`),
        pending: countWhere(sql`${r.status} = 'pending'`),
        blocked: countWhere(sql`${r.status} = 'blocked'`),
      })
      .from(r)
      .where(gte(r.created_at, since)),
    // One row per day in the range (including empty days) so the chart has no gaps.
    db.execute(sql`
      SELECT to_char(d.day, 'YYYY-MM-DD') AS day,
             count(r.id)::int                                    AS total,
             count(r.id) FILTER (WHERE r.status = 'sent')::int   AS sent,
             count(r.id) FILTER (WHERE r.status = 'failed')::int AS failed
      FROM generate_series((now() - make_interval(days => ${days - 1}))::date, now()::date, interval '1 day') AS d(day)
      LEFT JOIN ${r} r ON r.created_at::date = d.day
      GROUP BY d.day ORDER BY d.day`),
    db
      .select({
        template: campaigns.template,
        language: campaigns.language,
        campaigns: count(),
        sent: sumInt(campaigns.sent),
        failed: sumInt(campaigns.failed),
      })
      .from(campaigns)
      .where(gte(campaigns.created_at, since))
      .groupBy(campaigns.template, campaigns.language)
      .orderBy(desc(sumInt(campaigns.sent)), campaigns.template),
    db.select().from(campaigns).orderBy(desc(campaigns.created_at), desc(campaigns.id)).limit(5),
  ]);

  res.json({
    summary: {
      users: userCount.n,
      connections: connectionCount.n,
      campaigns: campaignCount.n,
      recipients_total: recipients.total,
      sent_total: recipients.sent,
      failed_total: recipients.failed,
      pending_total: recipients.pending,
      blocked_total: recipients.blocked,
    },
    daily_messages: daily.rows,
    templates,
    recent_campaigns: recent,
    range_days: days,
  });
});
