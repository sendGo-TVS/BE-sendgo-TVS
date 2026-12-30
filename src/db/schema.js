import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

const id = () => bigserial('id', { mode: 'number' }).primaryKey();
const ref = (name) => bigint(name, { mode: 'number' });
const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

export const users = pgTable(
  'users',
  {
    id: id(),
    username: text('username').notNull(),
    password_hash: text('password_hash').notNull(),
    role: text('role').notNull().default('user'),
    created_at: createdAt(),
  },
  (t) => [uniqueIndex('users_username_lower').on(sql`lower(${t.username})`)],
);

// One row per Whapi channel. phone_number_id holds the Whapi channel id.
export const connections = pgTable('connections', {
  id: id(),
  phone_number: text('phone_number').notNull(),
  phone_number_id: text('phone_number_id').notNull().unique(),
  access_token: text('access_token').notNull(),
  business_account_id: text('business_account_id'),
  app_id: text('app_id'),
  label: text('label'),
  created_at: createdAt(),
});

export const userConnections = pgTable(
  'user_connections',
  {
    user_id: ref('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    connection_id: ref('connection_id').notNull().references(() => connections.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.user_id, t.connection_id] })],
);

// Whapi has no Meta-approved templates, so templates live here.
// components is Meta's shape (HEADER / BODY / FOOTER / BUTTONS).
export const templates = pgTable(
  'templates',
  {
    id: id(),
    connection_id: ref('connection_id').notNull().references(() => connections.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    language: text('language').notNull(),
    category: text('category'),
    status: text('status').notNull().default('APPROVED'),
    components: jsonb('components').notNull(),
    created_at: createdAt(),
  },
  (t) => [unique('templates_connection_name_language').on(t.connection_id, t.name, t.language)],
);

export const campaigns = pgTable(
  'campaigns',
  {
    id: id(),
    name: text('name').notNull(),
    connection_id: ref('connection_id').notNull().references(() => connections.id, { onDelete: 'cascade' }),
    created_by: ref('created_by').references(() => users.id, { onDelete: 'set null' }),
    template: text('template').notNull(),
    language: text('language').notNull(),
    status: text('status').notNull().default('sending'),
    total: integer('total').notNull().default(0),
    sent: integer('sent').notNull().default(0),
    failed: integer('failed').notNull().default(0),
    // Recipients skipped because their number is in the connection's block list.
    blocked: integer('blocked').notNull().default(0),
    // Opt-out line added to each message ("{link}" = the recipient's own link), or null.
    optout_text: text('optout_text'),
    created_at: createdAt(),
  },
  (t) => [index('campaigns_created_at').on(t.created_at)],
);

export const campaignRecipients = pgTable(
  'campaign_recipients',
  {
    id: id(),
    campaign_id: ref('campaign_id').notNull().references(() => campaigns.id, { onDelete: 'cascade' }),
    phone_number: text('phone_number').notNull(),
    status: text('status').notNull().default('pending'), // pending | sent | failed | blocked
    wa_message_id: text('wa_message_id'),
    error: text('error'),
    // Random code in this recipient's opt-out link (/u/<code>); null when the campaign has none.
    optout_token: text('optout_token').unique(),
    created_at: createdAt(),
  },
  (t) => [index('campaign_recipients_campaign').on(t.campaign_id)],
);

// WhatsApp Status posts (stories). They expire on WhatsApp after 24 hours;
// this table keeps the history.
export const statuses = pgTable(
  'statuses',
  {
    id: id(),
    connection_id: ref('connection_id').notNull().references(() => connections.id, { onDelete: 'cascade' }),
    created_by: ref('created_by').references(() => users.id, { onDelete: 'set null' }),
    type: text('type').notNull(), // text | image
    caption: text('caption'),
    media_url: text('media_url'),
    background_color: text('background_color'),
    audience: jsonb('audience'), // null = all contacts, else a list of numbers
    wa_message_id: text('wa_message_id'),
    created_at: createdAt(),
  },
  (t) => [index('statuses_connection_created').on(t.connection_id, t.created_at)],
);

// Tags associated with a WhatsApp connection (account_id -> connections.id).
export const tags = pgTable(
  'tags',
  {
    id: id(),
    tag: text('tag').notNull(),
    // Creator only; tags belong to the connection, so deleting the user keeps the tag.
    user_id: ref('user_id').references(() => users.id, { onDelete: 'set null' }),
    account_id: ref('account_id').notNull().references(() => connections.id, { onDelete: 'cascade' }),
    created_at: createdAt(),
    updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
  },
  (t) => [
    unique('tags_account_id_tag').on(t.account_id, t.tag),
    index('tags_account_id').on(t.account_id),
  ],
);

// Contact phone numbers tagged under a WhatsApp connection.
// Supports multiple tags per phone number, with strict isolation per tag and no duplicate tags on the same number.
export const contactTags = pgTable(
  'contact_tags',
  {
    id: id(),
    account_id: ref('account_id').notNull().references(() => connections.id, { onDelete: 'cascade' }),
    phone_number: text('phone_number').notNull(),
    tag_id: ref('tag_id').notNull().references(() => tags.id, { onDelete: 'cascade' }),
    created_at: createdAt(),
  },
  (t) => [
    unique('contact_tags_account_phone_tag').on(t.account_id, t.phone_number, t.tag_id),
    index('contact_tags_tag_id').on(t.tag_id),
    index('contact_tags_account_phone').on(t.account_id, t.phone_number),
  ],
);

// Tags assigned to a user. A non-admin user sees only inbox chats whose number
// is in one of their tags (and none when they have no tags). Admins see all.
export const userTags = pgTable(
  'user_tags',
  {
    user_id: ref('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    tag_id: ref('tag_id').notNull().references(() => tags.id, { onDelete: 'cascade' }),
    created_at: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.user_id, t.tag_id] }), index('user_tags_tag_id').on(t.tag_id)],
);

// Numbers that must never receive campaign messages from a connection.
// Campaigns record them as 'blocked' recipients and skip sending.
export const blockedNumbers = pgTable(
  'blocked_numbers',
  {
    id: id(),
    account_id: ref('account_id').notNull().references(() => connections.id, { onDelete: 'cascade' }),
    phone_number: text('phone_number').notNull(),
    reason: text('reason'),
    created_by: ref('created_by').references(() => users.id, { onDelete: 'set null' }),
    created_at: createdAt(),
  },
  (t) => [unique('blocked_numbers_account_phone').on(t.account_id, t.phone_number)],
);
