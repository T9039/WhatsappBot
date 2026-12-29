/**
 * Make the Baileys event buffer keep every buffered event it currently drops or overwrites, in
 * lib/Utils/event-buffer.js.
 *
 * While the buffer is on (from a linked account's connect until the offline marker or 30 seconds,
 * and around every node the socket processes), append() folds what is emitted into one batch per
 * flush. Three of its merges lose data the adapter reports:
 *
 *  1. `messaging-history.set` merges chats, contacts, messages and past participants, and drops
 *     `lidPnMappings`: a sync emitted while buffering reaches the listener without its lid to phone
 *     pairs, while the same sync emitted unbuffered keeps them.
 *  2. `messages.update` merges the updates of one message with Object.assign. A decrypted RSVP arrives
 *     as `{ eventResponses: [rsvp] }` keyed by its event, so of several answers to one event in the
 *     window only the last is delivered.
 *  3. `absorbingChatUpdate` folds a buffered chat update into a history chunk or upsert with the
 *     update winning unless its timestamp is older, so a chunk arriving after a message update (a
 *     non-content message's time is later than the chunk's own) loses its own last-message time. The
 *     library's pre-7.3 merge kept the existing chunk's fields instead, as the adapter relies on.
 *
 * The patch concatenates the pairs into the consolidated history set, concatenates the RSVPs of a
 * message, and restores the chunk-wins merge. Every other field keeps the library's merge. The adapter
 * already takes one pair and one RSVP per entry.
 *
 * A fourth merge, `groups.update`, was patched until Baileys 7.3.1 restructured it: WhatsApp's
 * per-changed-setting notifications now fold later-wins into one update per group, so the old
 * first-wins guard (and the flattened emit list it needed) is gone upstream and this patcher no
 * longer carries either site.
 *
 * Exact and self-disabling, like the other patchers: the sites are all or nothing, an unknown
 * shape fails rather than shipping unpatched, and a library that carries the fixes itself (a buffer
 * that handles lidPnMappings and eventResponses) is left alone. A library that carries only one of
 * them fails too, as an unknown shape.
 *
 * **RETIRE THIS** once @whiskeysockets/baileys keeps these lists and the chunk-wins merge itself:
 * at 7.3.1 the library still loses them.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { writeFileAtomic } = require('./atomic-write');

const DEFAULT_BAILEYS = path.join(__dirname, '..', 'node_modules', '@whiskeysockets', 'baileys');
const BUFFER_PATH = path.join('lib', 'Utils', 'event-buffer.js');

const MARKER = 'OpenWA: keep every buffered history pair and RSVP';

const HISTORY_FIND = '            data.historySets.syncType = eventData.syncType;\n';
const HISTORY_REPLACE = `${HISTORY_FIND}            // ${MARKER}: the sync's lid to phone pairs, which the consolidated set used to leave out
            data.historySets.lidPnMappings = [...(data.historySets.lidPnMappings || []), ...(eventData.lidPnMappings || [])];
`;

const HISTORY_EMIT_FIND = '            pastParticipants: data.historySets.pastParticipants,\n';
const HISTORY_EMIT_REPLACE = `${HISTORY_EMIT_FIND}            lidPnMappings: data.historySets.lidPnMappings,
`;

const RSVP_FIND = `                    const msgUpdate = data.messageUpdates[keyStr] || { key, update: {} };
                    Object.assign(msgUpdate.update, update);`;

const RSVP_REPLACE = `                    const msgUpdate = data.messageUpdates[keyStr] || { key, update: {} };
                    // One RSVP per update: keep every one rather than the last
                    const eventResponses = [...(msgUpdate.update.eventResponses || []), ...(update.eventResponses || [])];
                    Object.assign(msgUpdate.update, update);
                    if (eventResponses.length) {
                        msgUpdate.update.eventResponses = eventResponses;
                    }`;

const CHAT_MERGE_FIND = `        if (update) {
            logger.debug({ chatId }, 'absorbed chat update in existing chat');
            // history may already have a newer last message than the buffered one
            const olderMessage = !!update.conversationTimestamp &&
                !!existing.conversationTimestamp &&
                toNumber(update.conversationTimestamp) < toNumber(existing.conversationTimestamp);
            if (olderMessage) {
                const rest = { ...update };
                delete rest.messages;
                delete rest.conversationTimestamp;
                concatChats(existing, rest);
            }
            else {
                concatChats(existing, update);
            }
            delete data.chatUpdates[chatId];
        }`;

const CHAT_MERGE_REPLACE = `        if (update) {
            logger.debug({ chatId }, 'absorbed chat update in existing chat');
            // A history chunk arrived after this buffered update and is newer than it: keep the
            // chunk's own last message and time (the pre-7.3 merge), so a discarded message update
            // cannot overwrite them, while keeping update-only fields and the summed unread count.
            concatChats(update, existing);
            Object.assign(existing, update);
            delete data.chatUpdates[chatId];
        }`;

const SITES = [
  ['history set append', HISTORY_FIND, HISTORY_REPLACE],
  ['history set emit', HISTORY_EMIT_FIND, HISTORY_EMIT_REPLACE],
  ['messages.update merge', RSVP_FIND, RSVP_REPLACE],
  ['history chat merge', CHAT_MERGE_FIND, CHAT_MERGE_REPLACE],
];

/** A library that keeps both lists itself. */
function carriesFix(source) {
  return source.includes('lidPnMappings') && source.includes('eventResponses');
}

/** Apply the transform. Returns {skipped, reason} or {note}, never a partial write. */
function applyEventBufferPatch(baileysDir = DEFAULT_BAILEYS) {
  const file = path.join(baileysDir, BUFFER_PATH);
  if (!fs.existsSync(file)) {
    throw new Error(`@whiskeysockets/baileys ${BUFFER_PATH} not found at ${file}`);
  }
  const source = fs.readFileSync(file, 'utf8');
  if (source.includes(MARKER)) {
    // Finish a patch applied by an earlier version of this script (marker present, newer sites missing).
    const missing = SITES.filter(([, , replace]) => !source.includes(replace));
    if (missing.length === 0) {
      return { skipped: true, reason: 'already patched' };
    }
    let upgraded = source;
    for (const [label, find, replace] of missing) {
      const count = upgraded.split(find).length - 1;
      if (count !== 1) {
        throw new Error(
          `expected exactly 1 ${label} site in ${BUFFER_PATH}, found ${count}; ` +
            'the upstream shape changed, so check what the buffer now keeps before removing this patcher',
        );
      }
      upgraded = upgraded.replace(find, () => replace);
    }
    writeFileAtomic(file, upgraded);
    return {
      note: 'the event buffer keeps the history sync lid to phone pairs and every RSVP, and its history chats keep their own fields',
    };
  }
  const counts = SITES.map(([, find]) => source.split(find).length - 1);
  if (counts.every(count => count === 0) && carriesFix(source)) {
    return { skipped: true, reason: 'the library already keeps every buffered history pair and RSVP' };
  }
  SITES.forEach(([label], i) => {
    if (counts[i] !== 1) {
      throw new Error(
        `expected exactly 1 ${label} site in ${BUFFER_PATH}, found ${counts[i]}; ` +
          'the upstream shape changed, so check what the buffer now keeps before removing this patcher',
      );
    }
  });
  let patched = source;
  for (const [, find, replace] of SITES) patched = patched.replace(find, () => replace);
  writeFileAtomic(file, patched);
  return {
    note: 'the event buffer keeps the history sync lid to phone pairs and every RSVP, and its history chats keep their own fields',
  };
}

function run() {
  const bestEffort = process.argv.includes('--best-effort');
  try {
    const result = applyEventBufferPatch();
    console.log(`patch-baileys-event-buffer: ${result.skipped ? `skipped, ${result.reason}` : result.note}`);
  } catch (error) {
    if (bestEffort) {
      console.warn(`patch-baileys-event-buffer: skipped, ${error.message}`);
      return;
    }
    console.error(`patch-baileys-event-buffer: ${error.message}`);
    process.exitCode = 1;
  }
}

if (require.main === module) run();

/**
 * The stand-down branches above as a predicate, for the startup guard (engine-patch-status.ts): this
 * patch's marker, or a library that keeps both lists itself. Unreadable reads as applied, like the
 * siblings.
 */
function isApplied(baileysDir = DEFAULT_BAILEYS) {
  try {
    const source = fs.readFileSync(path.join(baileysDir, BUFFER_PATH), 'utf8');
    if (source.includes(MARKER)) {
      return SITES.every(([, , replace]) => source.includes(replace));
    }
    return carriesFix(source);
  } catch {
    return true;
  }
}

module.exports = {
  applyEventBufferPatch,
  isApplied,
  SITES,
  HISTORY_FIND,
  HISTORY_EMIT_FIND,
  RSVP_FIND,
  CHAT_MERGE_FIND,
  MARKER,
};
