# OpenWA sticker bot

Host-side bot that listens to OpenWA's Socket.IO event stream, converts an image into a WhatsApp sticker, and sends it back through the OpenWA API.

## Commands

Tag the bot (`@Bot`) and send `!help` in a group to get the help menu. In a private chat, `!help` works without the tag. The bot recognizes mentions by phone JID or privacy LID (it resolves `@lid` IDs through the gateway's contact-phone endpoint).

Commands start with `!` and use terminal-style flags:

```
!sticker [-c|--caption TEXT] [-q|--quote] [--no-quote] [--sound] [-h|--help]
!s       short form of !sticker
```

| Flag | Meaning |
| --- | --- |
| `-c`, `--caption`, `-n`, `--name` `<text>` | Caption/metadata for the sticker (quote values with `"` or `'`) |
| `-q`, `--quote` | Send the sticker as a reply (default) |
| `--no-quote` | Send the sticker as a standalone message |
| `--sound` | Attach sound: use a video's audio track, or an audio/voice note quoted by an image |
| `-h`, `--help` | Reply with short usage |
| `!help` | Full help menu (when the bot is @mentioned, or in a DM) |

Video stickers are sent standalone: quoting a video puts the video message into the sticker's reply context, which makes WhatsApp show a broken/download placeholder. Image and text-command replies still use quotes.

Two ways to invoke:

- Send an **image** with `!sticker` as its caption.
- Send `!sticker` as a **reply/quote** to an earlier image.

Examples:

```
!sticker
!sticker -c "Good morning"
!s --caption="Salam" --no-quote
!sticker --sound
!sticker --help
```

On Baileys, the gateway converts raster `image/*` to a 512×512 WebP sticker at send time. Videos are converted locally by the bot with `ffmpeg` into an animated 512×512 WebP (capped at 100 frames / 10 fps by default) before being sent — the gateway itself refuses `video/*` on the sticker route. A bad flag, an unsupported target, or oversized media gets a text reply explaining the problem.

Video conversion can be tuned with `VIDEO_STICKER_FPS`, `VIDEO_STICKER_FRAMES`, and `VIDEO_STICKER_QUALITY`. The bot re-encodes at progressively lower quality until the WebP is under 450 KiB, because WhatsApp rejects animated stickers above 500 KB with a broken/download placeholder.

The bot also patches the RIFF size field after encoding: ffmpeg writing WebP to stdout leaves it at zero, and WhatsApp rejects such files.

### Sound stickers

`--sound` attaches audio to a sticker (Baileys only on the gateway side):

- On a **video** command, the bot extracts the video's own audio track.
- On an **image** command, reply to an audio or voice note; the bot uses that quoted message's audio.

The bot transcodes the audio with `ffmpeg` to mono 48 kHz Ogg Opus at 64 kbps, with gapless timestamps and stripped metadata, trims it to 30 seconds and keeps the result under 1 MB, matching WhatsApp's sound-sticker limits and iOS's stricter playback requirements. A video with no audio track, an image not replying to audio, or a failed conversion gets a text reply explaining the problem.

## Setup

```bash
cd /home/thuto/Projects/OpenWA/sticker-bot
npm install
cp .env.example .env   # then fill in the real API key / session id
npm start
```

Configuration is read from `sticker-bot/.env` (or real environment variables):

| Variable | Default | Description |
| --- | --- | --- |
| `OPENWA_BASE_URL` | `http://localhost:2785` | OpenWA gateway URL |
| `OPENWA_API_KEY` | — | API key (must be allowed to read the session and send messages) |
| `OPENWA_SESSION_ID` | — | Session UUID, not the session name |
| `STICKER_COMMAND` | `!sticker,!s` | Comma-separated command words |
| `MAX_MEDIA_BYTES` | `20971520` | Skip images larger than this |

The bot subscribes to `message.received` on the `/events` namespace, ignores its own sends, and processes messages sequentially. Socket.IO reconnects automatically and re-subscribes on every connect.

## Service

A user systemd unit is installed and enabled:

```bash
systemctl --user status openwa-sticker-bot
journalctl --user -u openwa-sticker-bot -f   # live logs
systemctl --user restart openwa-sticker-bot
```

It starts automatically at login, reconnects to the socket on its own, and restarts if the process exits. The bot only needs outbound access to the gateway's port.
