import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { io } from 'socket.io-client';
import { parseCommand, tokenize, USAGE } from './command.mjs';

// Load sticker-bot/.env without pulling in a dotenv dependency.
if (existsSync(new URL('./.env', import.meta.url))) {
  for (const line of readFileSync(new URL('./.env', import.meta.url), 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match) continue;
    const value = match[2].replace(/^["']|["']$/g, '');
    process.env[match[1]] ??= value;
  }
}

const BASE_URL = (process.env.OPENWA_BASE_URL || 'http://localhost:2785').replace(/\/$/, '');
const API_KEY = process.env.OPENWA_API_KEY;
const SESSION_ID = process.env.OPENWA_SESSION_ID;
const HELP_COMMAND = (process.env.HELP_COMMAND || '!help').toLowerCase();
const MAX_BYTES = Number(process.env.MAX_MEDIA_BYTES || 20 * 1024 * 1024);
const VIDEO_FPS = Number(process.env.VIDEO_STICKER_FPS || 10);
const VIDEO_FRAMES = Number(process.env.VIDEO_STICKER_FRAMES || 100);
const VIDEO_QUALITY = process.env.VIDEO_STICKER_QUALITY || '70';

if (!API_KEY || !SESSION_ID) {
  console.error('OPENWA_API_KEY and OPENWA_SESSION_ID are required (see .env.example)');
  process.exit(1);
}

const HELP_MENU = [
  '🤖 Sticker bot help',
  '',
  'Tag me and use ! in any chat or group:',
  `  @Bot ${HELP_COMMAND}                this menu`,
  '  !sticker                    turn an image or video into a sticker',
  '  !s                          short form of !sticker',
  '',
  'Flags:',
  '  -c, --caption TEXT          caption / name (quote values with spaces)',
  '  -n, --name TEXT             alias for --caption',
  '  -q, --quote                 reply with the sticker (default)',
  '  --no-quote                  send the sticker standalone',
  '  --sound                     attach audio (video track or quoted audio)',
  '  -h, --help                  short usage',
  '',
  'How to send a sticker:',
  '  • put !sticker in an image/video caption, or',
  '  • reply to an image or video with !sticker',
  '  • videos become animated WebP stickers (10 fps, up to 100 frames)',
  '',
  'Sound stickers (--sound, Baileys only):',
  '  • video: send the video with !sticker --sound; its audio track is used',
  '  • image: reply to an audio/voice note with an image captioned !sticker --sound',
  '  • audio is converted to Ogg Opus, trimmed to 30 seconds, max 1 MB',
  '',
  'Examples:',
  `  @Bot ${HELP_COMMAND}`,
  '  !sticker -c "Good morning"',
  '  !sticker --sound',
  '  !s --caption="Salam" --no-quote',
].join('\n');

const apiUrl = (path) => `${BASE_URL}${path}`;

async function api(path, { method = 'GET', headers = {}, body } = {}) {
  const response = await fetch(apiUrl(path), {
    method,
    headers: { 'X-API-Key': API_KEY, ...headers },
    body,
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`${method} ${path} -> ${response.status} ${detail.slice(0, 400)}`);
  }
  return response;
}

const sessionPath = `/api/sessions/${encodeURIComponent(SESSION_ID)}`;

// Identity of the linked account, used to recognise when the bot is @mentioned.
let botPhone = process.env.BOT_PHONE || '';
let botPushName = process.env.BOT_PUSH_NAME || '';
let botIds = new Set();

function rebuildBotIds() {
  botIds = new Set();
  if (botPhone) {
    botIds.add(botPhone);
    botIds.add(`${botPhone}@c.us`);
    botIds.add(`${botPhone}@s.whatsapp.net`);
  }
}
rebuildBotIds();

async function loadBotIdentity() {
  try {
    const response = await api(sessionPath);
    const detail = await response.json();
    if (detail.phone) botPhone = String(detail.phone);
    if (detail.pushName) botPushName = String(detail.pushName);
    rebuildBotIds();
    console.log(`bot identity: ${botPhone || 'unknown phone'} / ${botPushName || 'no push name'}`);
    return Boolean(botPhone);
  } catch (error) {
    console.error('could not read session identity:', error.message);
    return false;
  }
}

// The gateway may not be up yet when the service starts (a single failed fetch used to leave
// botPhone/botPushName empty for the process's whole lifetime, silently breaking the group
// mention gate in isBotMentioned). Retry with backoff, then again lazily on first use.
async function ensureBotIdentity() {
  if (botPhone) return true;
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    if (await loadBotIdentity()) return true;
    await new Promise((resolve) => setTimeout(resolve, Math.min(30000, attempt * 5000)));
  }
  return false;
}

async function sendText(chatId, text, quotedMessageId) {
  await api(`${sessionPath}/messages/send-text`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
    body: JSON.stringify({ chatId, text, quotedMessageId }),
  });
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isSamePhone(id) {
  if (!id || !botPhone) return false;
  const local = String(id).split('@')[0];
  return local === botPhone;
}

const lidCache = new Map();
async function resolveLidPhone(lid) {
  if (lidCache.has(lid)) return lidCache.get(lid);
  let phone = null;
  try {
    const response = await api(`${sessionPath}/contacts/${encodeURIComponent(lid)}/phone`);
    phone = (await response.json()).phone || null;
  } catch {
    phone = null;
  }
  lidCache.set(lid, phone);
  return phone;
}

async function isBotMentioned(data) {
  // Identity may have failed to load at startup; retry now that the gateway is clearly reachable
  // (this message just arrived through it).
  await ensureBotIdentity();
  const mentions = Array.isArray(data.mentionedIds) ? data.mentionedIds : [];
  for (const id of mentions) {
    if (botIds.has(id) || isSamePhone(id)) return true;
    if (String(id).endsWith('@lid') && (await resolveLidPhone(id)) === botPhone) return true;
  }
  const body = String(data.body || '');
  // Some clients put the display name in the body instead of a JID token.
  if (botPushName && new RegExp(`@${escapeRegExp(botPushName)}\\b`, 'i').test(body)) {
    return true;
  }
  // The mention may render as plain @<digits> (the contact's LID or phone number) with no
  // mentionedIds on the payload — resolve the token itself against the gateway.
  if (botPhone) {
    for (const match of body.matchAll(/@(\d{5,15})\b/g)) {
      const digits = match[1];
      if (digits === botPhone) return true;
      if ((await resolveLidPhone(`${digits}@lid`)) === botPhone) return true;
    }
  }
  return false;
}

function learnBotIds(data) {
  // Own sends carry the bot's id in `from` (phone JID or privacy LID).
  const from = data?.from;
  if (!from) return;
  if (isSamePhone(from) || String(from).endsWith('@lid')) botIds.add(from);
}

// Baileys' send-sticker route only accepts WebP or raster image/*; a video/* payload is
// refused with 400. Convert locally to an animated WebP (already 512x512 so the gateway
// passes the bytes through untouched). Frames are capped well below the gateway's 500 limit.
// WhatsApp refuses animated stickers over 500 KB with a "cannot download" placeholder,
// so re-encode at progressively lower quality until the file fits.
const STICKER_TARGET_BYTES = 450 * 1024;
const STICKER_HARD_MAX_BYTES = 500 * 1000;
// Gateway/Baileys limits for sound stickers.
const STICKER_SOUND_MAX_BYTES = 1_000_000;
const STICKER_SOUND_MAX_SECONDS = 30;
const STICKER_SOUND_MIMETYPE = 'audio/ogg; codecs=opus';
const STICKER_SOUND_BITRATE = '64k';

function runFfmpeg(input, { fps, frames, quality }) {
  return new Promise((resolve, reject) => {
    const ffmpeg = spawn('ffmpeg', [
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      'pipe:0',
      '-vf',
      `fps=${fps},scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2`,
      '-c:v',
      'libwebp',
      '-quality',
      String(quality),
      '-loop',
      '0',
      '-frames:v',
      String(frames),
      '-an',
      '-f',
      'webp',
      'pipe:1',
    ]);

    const chunks = [];
    let size = 0;
    let stderr = '';
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };

    ffmpeg.stdout.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BYTES) {
        fail(new Error('converted video sticker is too large'));
        ffmpeg.kill();
        return;
      }
      chunks.push(chunk);
    });
    ffmpeg.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    ffmpeg.on('error', (error) => fail(new Error(`ffmpeg is unavailable: ${error.message}`)));
    ffmpeg.on('close', (code) => {
      if (settled) return;
      if (code === 0) {
        settled = true;
        // ffmpeg writing WebP to stdout cannot seek back to patch the RIFF size, so it
        // leaves bytes 4..8 as zero. WhatsApp rejects WebP with an invalid RIFF size.
        const output = Buffer.concat(chunks);
        output.writeUInt32LE(output.length - 8, 4);
        resolve(output);
      } else {
        fail(new Error(`ffmpeg failed (${code}): ${stderr.slice(-400)}`));
      }
    });
    ffmpeg.stdin.on('error', () => {});
    ffmpeg.stdin.end(input);
  });
}

function runAudioFfmpeg(input) {
  return new Promise((resolve, reject) => {
    const ffmpeg = spawn('ffmpeg', [
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      'pipe:0',
      '-vn',
      '-map',
      '0:a:0',
      '-af',
      'aresample=48000:async=1:first_pts=0',
      '-ac',
      '1',
      '-ar',
      '48000',
      '-t',
      String(STICKER_SOUND_MAX_SECONDS),
      '-c:a',
      'libopus',
      '-b:a',
      STICKER_SOUND_BITRATE,
      '-vbr',
      'on',
      '-map_metadata',
      '-1',
      '-avoid_negative_ts',
      'make_zero',
      '-f',
      'ogg',
      'pipe:1',
    ]);

    const chunks = [];
    let size = 0;
    let stderr = '';
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };

    ffmpeg.stdout.on('data', (chunk) => {
      size += chunk.length;
      if (size > STICKER_SOUND_MAX_BYTES) {
        fail(new Error('converted sticker sound is larger than 1 MB'));
        ffmpeg.kill();
        return;
      }
      chunks.push(chunk);
    });
    ffmpeg.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    ffmpeg.on('error', (error) => fail(new Error(`ffmpeg is unavailable: ${error.message}`)));
    ffmpeg.on('close', (code) => {
      if (settled) return;
      if (code !== 0) {
        fail(new Error(`ffmpeg could not convert the audio (${code}): ${stderr.slice(-400)}`));
        return;
      }
      const output = Buffer.concat(chunks);
      if (!output.length) {
        fail(new Error('ffmpeg produced no audio'));
        return;
      }
      if (output.subarray(0, 4).toString('latin1') !== 'OggS' || !output.subarray(0, 512).includes('OpusHead')) {
        fail(new Error('ffmpeg did not produce Ogg Opus audio'));
        return;
      }
      settled = true;
      console.log(`  sound: ${output.length} bytes (Ogg Opus, ${STICKER_SOUND_BITRATE})`);
      resolve(output);
    });
    ffmpeg.stdin.on('error', () => {});
    ffmpeg.stdin.end(input);
  });
}

async function audioToStickerSound(input, noAudioMessage) {
  try {
    return await runAudioFfmpeg(input);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/matches no streams|does not contain any stream|does not contain any audio|invalid data found/i.test(message)) {
      throw new Error(noAudioMessage);
    }
    throw error;
  }
}

async function downloadMessageMedia(chatId, messageId) {
  const mediaPath = `${sessionPath}/messages/${encodeURIComponent(chatId)}/${encodeURIComponent(messageId)}/media`;
  const response = await api(mediaPath);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!bytes.length) throw new Error('media download returned no bytes');
  return { bytes, response };
}

async function videoToWebp(input) {
  const startQuality = Number(VIDEO_QUALITY) || 70;
  const attempts = [
    { fps: VIDEO_FPS, frames: VIDEO_FRAMES, quality: startQuality },
    { fps: VIDEO_FPS, frames: VIDEO_FRAMES, quality: 50 },
    { fps: Math.max(5, VIDEO_FPS - 2), frames: Math.min(80, VIDEO_FRAMES), quality: 45 },
    { fps: 6, frames: Math.min(60, VIDEO_FRAMES), quality: 35 },
    { fps: 5, frames: Math.min(40, VIDEO_FRAMES), quality: 25 },
  ];

  let smallest = null;
  for (const attempt of attempts) {
    const bytes = await runFfmpeg(input, attempt);
    if (!smallest || bytes.length < smallest.length) smallest = bytes;
    if (bytes.length <= STICKER_TARGET_BYTES) {
      console.log(`  sticker: ${bytes.length} bytes (${attempt.fps} fps, ${attempt.frames} frames, q${attempt.quality})`);
      return bytes;
    }
  }
  if (smallest.length <= STICKER_HARD_MAX_BYTES) {
    console.log(`  sticker: using smallest ${smallest.length} bytes (above ${STICKER_TARGET_BYTES} target)`);
    return smallest;
  }
  throw new Error(`video sticker is ${smallest.length} bytes; WhatsApp allows at most 500 KB`);
}

async function stickerCommand(message, options) {
  // Two ways to invoke:
  //   1. an image whose caption is "!sticker" / "!s" (with optional flags)
  //   2. "!sticker" as a reply/quote to an earlier image
  let mediaMessage = null;
  if (message.type === 'image' || message.type === 'video') {
    mediaMessage = message;
  } else if (message.type === 'text' && message.quotedMessage?.id) {
    mediaMessage = { id: message.quotedMessage.id, media: message.media };
  }
  if (!mediaMessage) {
    await sendText(message.chatId, USAGE, message.id);
    return;
  }

  const { bytes: downloadedBytes, response } = await downloadMessageMedia(message.chatId, mediaMessage.id);
  let bytes = downloadedBytes;
  if (bytes.length > MAX_BYTES) {
    await sendText(message.chatId, `Media too large (${bytes.length} bytes).`, message.id);
    return;
  }

  // The stored response header is authoritative; a quoted reply has no media block of its own.
  let mime = String(response.headers.get('content-type') || '').split(';')[0].trim();
  if (!mime || mime === 'application/octet-stream') {
    mime = String(mediaMessage.media?.mimetype || '').split(';')[0].trim();
  }
  if (!mime.startsWith('image/') && !mime.startsWith('video/')) {
    await sendText(message.chatId, '!sticker needs a raster image or a video.', message.id);
    return;
  }
  if (mime === 'image/svg+xml') {
    await sendText(message.chatId, '!sticker needs a raster image or a video.', message.id);
    return;
  }

  let sound = null;
  if (options.sound) {
    if (mime.startsWith('video/')) {
      sound = await audioToStickerSound(bytes, 'The video has no audio track to use with --sound.');
    } else if (message.type === 'image' && message.quotedMessage?.id) {
      const quoted = await downloadMessageMedia(message.chatId, message.quotedMessage.id);
      if (quoted.bytes.length > MAX_BYTES) {
        throw new Error(`Quoted audio too large (${quoted.bytes.length} bytes).`);
      }
      sound = await audioToStickerSound(quoted.bytes, 'The quoted message has no audio to use with --sound.');
    } else {
      throw new Error('--sound needs a video with audio, or an image sent as a reply to an audio or voice note.');
    }
  }

  if (mime.startsWith('video/')) {
    console.log(`  converting ${mime} video to animated WebP`);
    bytes = await videoToWebp(bytes);
    mime = 'image/webp';
  }

  // Baileys converts any raster image/* to a 512x512 WebP at send time.
  const payload = {
    chatId: message.chatId,
    base64: bytes.toString('base64'),
    mimetype: mime,
    ...(options.caption ? { caption: options.caption } : {}),
    ...(sound
      ? { sound: { base64: sound.toString('base64'), mimetype: STICKER_SOUND_MIMETYPE } }
      : {}),
  };
  // Quoting a video puts the videoMessage into the sticker's contextInfo; WhatsApp
  // then shows the broken/download placeholder instead of the sticker. Quotes to
  // text and image messages are fine, so only drop it for video captions.
  const quotedMessageId = options.quote && message.type !== 'video' ? message.id : undefined;
  const sendPath = `${sessionPath}/messages/send-sticker`;
  const headers = { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() };
  try {
    await api(sendPath, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...payload, quotedMessageId }),
    });
  } catch (error) {
    // A quote can be unresolvable for a message the gateway did not store;
    // retry as a standalone sticker rather than dropping the conversion.
    if (!quotedMessageId || !String(error.message).includes('404')) throw error;
    await api(sendPath, {
      method: 'POST',
      headers: { ...headers, 'Idempotency-Key': randomUUID() },
      body: JSON.stringify(payload),
    });
  }
}

let queue = Promise.resolve();
function enqueue(message, options) {
  queue = queue
    .then(() => stickerCommand(message, options))
    .catch((error) => {
      console.error('  failed:', error.message);
      sendText(message.chatId, `!sticker failed: ${error.message.slice(0, 300)}`).catch(() => {});
    });
}

const socket = io(`${BASE_URL}/events`, {
  auth: { apiKey: API_KEY },
  transports: ['websocket'],
  reconnection: true,
  reconnectionDelay: 1000,
  reconnectionDelayMax: 10000,
});

// Non-blocking: the socket listeners below must attach before any await, or a fast 'connect'
// would fire before its handler exists and the bot would never subscribe.
void ensureBotIdentity();

socket.on('connect', () => {
  console.log(`connected to ${BASE_URL}/events`);
  socket.emit('message', {
    type: 'subscribe',
    sessionId: SESSION_ID,
    events: ['message.received', 'message.sent', 'message.edited'],
    requestId: randomUUID(),
  });
});

socket.on('disconnect', (reason) => console.log(`disconnected (${reason}); reconnecting...`));
socket.on('connect_error', (error) => console.error('socket error:', error.message));

socket.on('message', async (msg) => {
  if (msg.type === 'error') {
    console.error(`server error: ${msg.code}: ${msg.message}`);
    return;
  }
  if (msg.type === 'subscribed') {
    console.log(`subscribed to ${msg.events.join(', ')} for session ${msg.sessionId}`);
    return;
  }
  if (msg.type !== 'event' || msg.payload?.sessionId !== SESSION_ID) return;

  const data = msg.payload.data || {};

  if (msg.payload.event === 'message.sent') {
    learnBotIds(data);
    return;
  }
  const event = msg.payload.event;
  if ((event !== 'message.received' && event !== 'message.edited') || data.fromMe) return;
  // WhatsApp delivers an edit as message.edited (same message, new text), not as a new message.
  // That payload names the message messageId instead of id; everything else matches.
  if (event === 'message.edited') data.id = data.messageId || data.id;
  await handleCommand(data, event);
});

// A body already answered for this message id is skipped, so a re-fired delivery or a no-op
// edit never double-replies — while an edit that changes the text into a valid command runs.
const handledBodies = new Map();
function alreadyHandled(data) {
  const key = data.id;
  if (!key) return false;
  const seen = handledBodies.get(key);
  handledBodies.set(key, data.body);
  if (handledBodies.size > 1000) handledBodies.delete(handledBodies.keys().next().value);
  return seen === data.body;
}

// An edited reply carries no quotedMessage on the wire; read the quote back from the stored
// row so a reply-based !sticker still finds its image after the edit.
async function hydrateQuote(data) {
  try {
    const response = await api(`${sessionPath}/messages?messageId=${encodeURIComponent(data.id)}&limit=1`);
    const rows = await response.json();
    const row = (Array.isArray(rows) ? rows : []).find((r) => r.waMessageId === data.id || r.id === data.id);
    const quote = row?.metadata?.quotedMessage;
    if (quote?.id) data.quotedMessage = { id: quote.id, body: quote.body ?? '' };
  } catch {
    // Without the quote the sticker command answers with the usage text; never block the edit.
  }
}

async function handleCommand(data, event) {
  if (alreadyHandled(data)) return;

  let tokens = [];
  try {
    tokens = tokenize(String(data.body || ''));
  } catch {
    // An unterminated quote in the text is not a valid command.
    return;
  }
  const from = data.author || data.from || data.chatId || 'unknown';

  if (tokens.some((token) => token.toLowerCase() === HELP_COMMAND)) {
    // In a DM there is nobody else to tag; in groups the bot must be @mentioned.
    if (data.isGroup && !(await isBotMentioned(data))) {
      console.log(`[${data.id}] ${from}: group ${HELP_COMMAND} without a bot mention — ignored`);
      return;
    }
    console.log(`[${data.id}] ${from}: help requested${event === 'message.edited' ? ' (after edit)' : ''}`);
    sendText(data.chatId, HELP_MENU, data.id).catch((error) => console.error('  help reply failed:', error.message));
    return;
  }

  const parsed = parseCommand(data.body);
  if (!parsed) return;

  if (event === 'message.edited' && data.type === 'text' && !data.quotedMessage) await hydrateQuote(data);

  console.log(
    `[${data.id}] ${from}: ${String(data.body).slice(0, 120)} (${data.type})${event === 'message.edited' ? ' [edited]' : ''}`,
  );

  if (parsed.error || parsed.options?.help) {
    const reply = parsed.error ? `!sticker: ${parsed.error}\n\n${USAGE}` : USAGE;
    sendText(data.chatId, reply, data.id).catch((error) => console.error('  reply failed:', error.message));
    return;
  }
  enqueue(data, parsed.options);
}
