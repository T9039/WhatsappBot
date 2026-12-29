/** WhatsApp's maximum sticker sound size in bytes (matches Baileys' MAX_STICKER_SOUND_BYTES). */
export const STICKER_SOUND_MAX_BYTES = 1_000_000;

/** WhatsApp's maximum sticker sound duration in seconds. */
export const STICKER_SOUND_MAX_SECONDS = 30;

/**
 * Whether `sound` is one of the two containers WhatsApp plays with a sound sticker: Ogg Opus (`OggS`
 * at offset 0 with an `OpusHead` identification header in the first 512 bytes) or MP4/M4A (`ftyp` at
 * offset 4). Mirrors Baileys' `readStickerSound` detection.
 */
export function isStickerSoundFormat(sound: Buffer): boolean {
  if (sound.length >= 4 && sound.toString('latin1', 0, 4) === 'OggS' && sound.subarray(0, 512).includes('OpusHead')) {
    return true;
  }
  return sound.length >= 8 && sound.toString('latin1', 4, 8) === 'ftyp';
}
