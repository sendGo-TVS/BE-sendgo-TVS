import { readFile } from 'node:fs/promises';
import { extname, basename } from 'node:path';

const BASE_URL = 'https://gate.whapi.cloud';

const IMAGE_TYPES = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

export class WhapiError extends Error {
  constructor(status, data) {
    super(data?.error?.message || data?.message || `Whapi request failed (${status})`);
    this.status = status;
    this.data = data;
  }
}

async function request(token, path, { method = 'GET', body, raw = false } = {}) {
  if (!token || token === 'your_token_here') {
    throw new Error('Whapi token is not set.');
  }

  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body && { 'Content-Type': 'application/json' }),
    },
    body: body && JSON.stringify(body),
  });

  if (raw && res.ok) return res;

  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new WhapiError(res.status, data);
  return data;
}

/**
 * Turn an image source into something Whapi accepts:
 * a URL is passed through, a local file is read and base64-encoded.
 * Read the file once and reuse the result when sending to many numbers.
 */
export async function loadImage(src) {
  if (/^https?:\/\//i.test(src)) return src;

  const mime = IMAGE_TYPES[extname(src).toLowerCase()];
  if (!mime) {
    throw new Error(`Unsupported image type: ${src} (use ${Object.keys(IMAGE_TYPES).join(', ')})`);
  }
  const data = await readFile(src);
  return `data:${mime};name=${basename(src)};base64,${data.toString('base64')}`;
}

/**
 * A Whapi client bound to one channel token.
 * `to` is a phone number with country code ("94771234567") or a chat id ("...@g.us").
 */
export function whapi(token) {
  return {
    /** Channel status + the linked WhatsApp number (`user.id`). */
    health: () => request(token, '/health'),

    sendText: (to, body, typingTime = 0) =>
      request(token, '/messages/text', { method: 'POST', body: { to, body, typing_time: typingTime } }),

    /** `media` is a URL or data URI (see loadImage). */
    sendImage: (to, media, caption) =>
      request(token, '/messages/image', { method: 'POST', body: { to, media, ...(caption && { caption }) } }),

    /** Interactive message (real buttons). See https://whapi.readme.io/reference/sendmessageinteractive */
    sendInteractive: (payload) => request(token, '/messages/interactive', { method: 'POST', body: payload }),

    /** `count`: 1 = single choice, 0 = any number of answers. */
    sendPoll: (to, title, options, count = 1) =>
      request(token, '/messages/poll', { method: 'POST', body: { to, title, options, count } }),

    /** WhatsApp Status (story). Seen by contacts for 24 hours; `contacts` limits the audience. */
    postTextStory: (body) => request(token, '/messages/story/text', { method: 'POST', body }),
    postMediaStory: (body) => request(token, '/messages/story/media', { method: 'POST', body }),

    chats: (count = 100) => request(token, `/chats?count=${count}`),

    messages: (chatId, count = 100) =>
      request(token, `/messages/list/${encodeURIComponent(chatId)}?count=${count}`),

    /** Raw fetch Response for a media file, so it can be streamed. */
    media: (mediaId) => request(token, `/media/${encodeURIComponent(mediaId)}`, { raw: true }),
  };
}
