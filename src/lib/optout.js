import { randomBytes } from 'node:crypto';
import { HttpError } from './errors.js';

export const OPTOUT_PLACEHOLDER = '{link}';
const MAX_OPTOUT_TEXT = 300;

/** A random, URL-safe code for one recipient's opt-out link (12 chars, 72 bits). */
export const newOptOutToken = () => randomBytes(9).toString('base64url');

/**
 * Base URL of the frontend that serves the /u/:token page. PUBLIC_APP_URL, or the
 * first CORS_ORIGIN when it is not set.
 */
function appBaseUrl() {
  const raw = process.env.PUBLIC_APP_URL || (process.env.CORS_ORIGIN || '').split(',')[0];
  const base = String(raw ?? '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(base)) {
    throw new HttpError(500, 'PUBLIC_APP_URL is not set on the server, so opt-out links cannot be built');
  }
  return base;
}

export const optOutLink = (token) => `${appBaseUrl()}/u/${token}`;

/** Validates the opt-out text from a campaign request. Returns null when there is none. */
export function normalizeOptOutText(raw) {
  if (raw === undefined || raw === null) return null;
  const text = String(raw).trim();
  if (!text) return null;
  if (!text.includes(OPTOUT_PLACEHOLDER)) {
    throw new HttpError(400, `The opt-out text must contain ${OPTOUT_PLACEHOLDER} where the link goes`);
  }
  if (text.length > MAX_OPTOUT_TEXT) {
    throw new HttpError(400, `The opt-out text must be ${MAX_OPTOUT_TEXT} characters or fewer`);
  }
  appBaseUrl(); // fail before creating the campaign if links can't be built
  return text;
}

/**
 * Adds the opt-out line to a rendered message (see renderTemplate). Polls can't
 * carry extra text, so the line goes in `after`, sent as a separate text message.
 */
export function withOptOut(message, line) {
  if (!line) return message;
  const join = (text) => (text ? `${text}\n\n${line}` : line);

  if (message.kind === 'poll') return { ...message, after: line };
  if (message.kind === 'interactive') {
    return {
      ...message,
      payload: { ...message.payload, body: { ...message.payload.body, text: join(message.payload.body?.text) } },
      fallback: withOptOut(message.fallback, line),
    };
  }
  return { ...message, text: join(message.text) };
}
