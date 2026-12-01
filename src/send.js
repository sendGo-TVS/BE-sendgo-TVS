import { parseArgs } from 'node:util';
import { whapi, loadImage } from './whapi.js';

const USAGE = `Usage: npm run send -- <numbers> [message] [--image <file or url>]

  numbers   one or more numbers, comma-separated (country code, no +)
  message   text, or the image caption when --image is used
  --image   path to a .jpg/.png/.webp/.gif file, or an image URL

Examples:
  npm run send -- 94771234567 Hello there
  npm run send -- 94771234567,94711111111 Hello all
  npm run send -- 94771234567,94711111111 "Check this out" --image ./photo.jpg`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { image: { type: 'string', short: 'i' } },
});

const [numberArg, ...words] = positionals;
const numbers = (numberArg ?? '').split(',').map((n) => n.trim()).filter(Boolean);
const message = words.join(' ');

if (!numbers.length || (!message && !values.image)) {
  console.error(USAGE);
  process.exit(1);
}

const client = whapi(process.env.WHAPI_TOKEN);

// Random pause between recipients so the number looks less like a spam bot.
const pause = () => new Promise((r) => setTimeout(r, 3000 + Math.random() * 5000));

try {
  const media = values.image && (await loadImage(values.image));
  let failed = 0;

  for (const [i, to] of numbers.entries()) {
    if (i > 0) await pause();
    try {
      const data = media ? await client.sendImage(to, media, message) : await client.sendText(to, message);
      console.log(`✔ ${to}  (${data.message?.id})`);
    } catch (err) {
      failed++;
      console.error(`✘ ${to}  ${err.message}`);
    }
  }

  console.log(`\nDone: ${numbers.length - failed} sent, ${failed} failed`);
  process.exit(failed ? 1 : 0);
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
