import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { db, templates } from '../db/index.js';
import { WhapiError } from '../whapi.js';
import { HttpError } from './errors.js';

const BUTTON_TYPES = { url: 'URL', call: 'PHONE_NUMBER', reply: 'QUICK_REPLY', copy: 'COPY_CODE' };
const HEADER_FORMATS = ['TEXT', 'IMAGE'];
const MAX_BUTTONS = 3;
const MAX_BUTTON_TEXT = 20; // WhatsApp truncates longer button labels
const POLL_OPTIONS = { min: 2, max: 12 };

const isUrl = (v) => /^https?:\/\//i.test(v || '');

function buildButtons(buttons) {
  if (buttons.length > MAX_BUTTONS) throw new HttpError(400, `At most ${MAX_BUTTONS} buttons`);
  return buttons.map((b) => {
    const type = BUTTON_TYPES[b.type];
    const text = String(b.text ?? '').trim();
    if (!type) throw new HttpError(400, `Unknown button type "${b.type}" (use ${Object.keys(BUTTON_TYPES).join(', ')})`);
    if (!text) throw new HttpError(400, 'Every button needs text');
    if (text.length > MAX_BUTTON_TEXT) throw new HttpError(400, `Button text "${text}" is longer than ${MAX_BUTTON_TEXT} characters`);
    if (type === 'URL' && !isUrl(b.url)) throw new HttpError(400, `Button "${text}" needs an http(s) url`);
    if (type === 'PHONE_NUMBER' && !String(b.phone_number ?? '').trim()) throw new HttpError(400, `Button "${text}" needs a phone_number`);
    if (type === 'COPY_CODE' && !String(b.copy_code ?? '').trim()) throw new HttpError(400, `Button "${text}" needs a copy_code`);
    return {
      type,
      text,
      ...(type === 'URL' && { url: b.url.trim() }),
      ...(type === 'PHONE_NUMBER' && { phone_number: b.phone_number.trim() }),
      ...(type === 'COPY_CODE' && { copy_code: b.copy_code.trim() }),
    };
  });
}

/**
 * Build Meta-style components from the payload the frontend sends. Three kinds:
 *  - message: { header?, body, footer? }
 *  - buttons: { header?, body, footer?, buttons: [{ type: url|call|reply|copy, text, url?, phone_number?, copy_code? }] }
 *  - poll:    { body (the question), poll: { options: string[], multiple?: boolean } }
 */
export function buildComponents({ header, body, footer, buttons, poll }) {
  if (!body?.trim()) throw new HttpError(400, 'body is required');

  if (poll) {
    if (header || footer || buttons?.length) throw new HttpError(400, 'A poll has only a question and options');
    const options = (poll.options ?? []).map((o) => String(o ?? '').trim()).filter(Boolean);
    if (options.length < POLL_OPTIONS.min || options.length > POLL_OPTIONS.max) {
      throw new HttpError(400, `A poll needs ${POLL_OPTIONS.min}–${POLL_OPTIONS.max} options`);
    }
    if (new Set(options.map((o) => o.toLowerCase())).size !== options.length) {
      throw new HttpError(400, 'Poll options must be different from each other');
    }
    return [
      { type: 'BODY', text: body.trim() },
      { type: 'POLL', options, multiple: !!poll.multiple },
    ];
  }

  const components = [];

  if (header) {
    const format = String(header.format || '').toUpperCase();
    if (!HEADER_FORMATS.includes(format)) {
      throw new HttpError(400, `Unsupported header format "${header.format}" (use ${HEADER_FORMATS.join(' or ')})`);
    }
    if (format === 'TEXT') {
      if (!header.text?.trim()) throw new HttpError(400, 'header.text is required for a TEXT header');
      components.push({ type: 'HEADER', format, text: header.text.trim() });
    } else {
      if (!isUrl(header.example)) throw new HttpError(400, 'An IMAGE header needs a public image URL');
      components.push({ type: 'HEADER', format, media_url: header.example });
    }
  }

  components.push({ type: 'BODY', text: body.trim() });
  if (footer?.trim()) components.push({ type: 'FOOTER', text: footer.trim() });
  if (buttons?.length) components.push({ type: 'BUTTONS', buttons: buildButtons(buttons) });

  return components;
}

/** Template row -> the WhatsAppTemplate shape the frontend renders. */
export function toApiTemplate(row) {
  return {
    id: String(row.id),
    name: row.name,
    language: row.language,
    status: row.status,
    category: row.category,
    components: row.components,
  };
}

/** Find a template by name, preferring the exact language. */
export async function findTemplate(connectionId, name, language) {
  const [row] = await db
    .select()
    .from(templates)
    .where(and(eq(templates.connection_id, connectionId), eq(templates.name, name)))
    .orderBy(desc(sql`${templates.language} = ${language}`), asc(templates.id))
    .limit(1);
  if (!row) throw new HttpError(404, `Template "${name}" (${language}) not found on this connection`);
  return toApiTemplate(row);
}

// Replace {{1}}, {{2}}… with values; unfilled placeholders are left as-is.
const fill = (text, values = []) => text.replace(/\{\{\s*(\d+)\s*\}\}/g, (m, n) => values[n - 1] ?? m);

const WHAPI_BUTTON_TYPES = { URL: 'url', PHONE_NUMBER: 'call', QUICK_REPLY: 'quick_reply', COPY_CODE: 'copy' };

/**
 * Turn a template into the message to send:
 *  - { kind: 'poll', title, options, count }
 *  - { kind: 'interactive', payload, fallback }  — real buttons; `fallback` is a plain
 *    message with the buttons as text links, used if Whapi rejects the buttons
 *  - { kind: 'plain', text, media }              — text, or an image with a caption
 *
 * @param params  optional Meta-style send components: [{ type: 'body'|'header', parameters: [{ text }] }]
 * @param image   overrides the template's header image URL
 */
export function renderTemplate(template, { params = [], image } = {}) {
  const values = (type) => params.find((p) => p.type === type)?.parameters?.map((p) => p.text) ?? [];
  const get = (type) => template.components.find((c) => c.type === type);

  const header = get('HEADER');
  const body = fill(get('BODY')?.text ?? '', values('body'));
  const footer = get('FOOTER')?.text;
  const poll = get('POLL');
  const buttons = get('BUTTONS')?.buttons ?? [];

  if (poll) return { kind: 'poll', title: body, options: poll.options, count: poll.multiple ? 0 : 1 };

  const headerText = header?.format === 'TEXT' ? fill(header.text, values('header')) : null;
  const media = header?.format === 'IMAGE' ? image || header.media_url : null;

  // Plain WhatsApp formatting: *bold* header, _italic_ footer.
  const plain = (extra = []) => ({
    kind: 'plain',
    text: [headerText && `*${headerText}*`, body, footer && `_${footer}_`, ...extra].filter(Boolean).join('\n\n'),
    media,
  });

  if (!buttons.length) return plain();

  const links = buttons
    .map((b) =>
      b.type === 'URL' ? `🔗 ${b.text}: ${b.url}` :
      b.type === 'PHONE_NUMBER' ? `📞 ${b.text}: ${b.phone_number}` :
      b.type === 'COPY_CODE' ? `🔑 ${b.text}: ${b.copy_code}` : null,
    )
    .filter(Boolean);

  return {
    kind: 'interactive',
    payload: {
      type: 'button',
      ...(headerText && { header: { text: headerText } }),
      ...(media && { media }),
      body: { text: body },
      ...(footer && { footer: { text: footer } }),
      action: {
        buttons: buttons.map((b, i) => ({
          type: WHAPI_BUTTON_TYPES[b.type],
          title: b.text,
          id: `btn_${i + 1}`,
          ...(b.url && { url: b.url }),
          ...(b.phone_number && { phone_number: b.phone_number }),
          ...(b.copy_code && { copy_code: b.copy_code }),
        })),
      },
    },
    fallback: plain(links.length ? [links.join('\n')] : []),
  };
}

/** Send a rendered template to one recipient. Resolves to Whapi's response. */
export async function sendRendered(client, to, message) {
  if (message.kind === 'poll') return client.sendPoll(to, message.title, message.options, message.count);

  if (message.kind === 'interactive') {
    try {
      return await client.sendInteractive({ to, ...message.payload });
    } catch (err) {
      // Whapi says buttons depend on Meta and can stop working; still deliver the message.
      if (!(err instanceof WhapiError) || err.status >= 500) throw err;
      console.warn(`Buttons rejected for ${to} (${err.message}); sending as text with links instead.`);
      return sendRendered(client, to, message.fallback);
    }
  }

  return message.media ? client.sendImage(to, message.media, message.text) : client.sendText(to, message.text);
}
