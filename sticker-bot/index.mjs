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
  '  -h, --help                  short usage',
  '',
  'How to send media:',
  '  • put !sticker in the image/video caption, or',
  '  • reply to an image or video with !sticker',
  '  • videos become animated WebP stickers (10 fps, up to 100 frames)',
  '',
  'Examples:',
  `  @Bot ${HELP_COMMAND}`,
  '  !sticker -c "Good morning"',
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

