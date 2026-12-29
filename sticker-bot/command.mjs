function commands() {
  return (process.env.STICKER_COMMAND || '!sticker,!s')
    .split(',')
    .map((command) => command.trim().toLowerCase())
    .filter(Boolean);
}

export const USAGE = [
  'Sticker bot — terminal-style commands:',
  '  !sticker [-c|--caption TEXT] [-q|--quote] [--no-quote] [--sound]',
  '  !s       same command, short form',
  '',
  'Send an image with !sticker as its caption, or reply to an image with !sticker.',
  'Add --sound on a video to use its audio track, or reply to an audio/voice note with',
  'an image captioned !sticker --sound to use that quoted audio.',
  'Flags: -c/--caption text, -n/--name alias, -q/--quote reply (default),',
  '       --no-quote send standalone, --sound attach audio, -h/--help this message.',
].join('\n');

const FLAGS = {
  '-c': 'caption', '--caption': 'caption', '-n': 'caption', '--name': 'caption',
  '-q': 'quote', '--quote': 'quote', '--no-quote': 'no-quote',
  '--sound': 'sound',
  '-h': 'help', '--help': 'help',
};

export function tokenize(text) {
  const tokens = [];
  let current = '';
  let quote = null;
  let started = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quote) {
      if (char === '\\' && i + 1 < text.length) {
        current += text[++i];
      } else if (char === quote) {
        quote = null;
      } else {
        current += char;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      started = true;
    } else if (/\s/.test(char)) {
      if (started) {
        tokens.push(current);
        current = '';
        started = false;
      }
    } else {
      current += char;
      started = true;
    }
  }
  if (quote) throw new Error('unterminated quote');
  if (started) tokens.push(current);
  return tokens;
}

export function parseCommand(body) {
  let tokens;
  try {
    tokens = tokenize(String(body || '').trim());
  } catch (error) {
    return { error: error.message };
  }
  // A mention may come before the command, e.g. "@Bot !sticker -c hello".
  const commandIndex = tokens.findIndex((token) => commands().includes(token.toLowerCase()));
  if (commandIndex === -1) return null;

  const options = { caption: undefined, quote: true, help: false, sound: false };
  for (let i = commandIndex + 1; i < tokens.length; i += 1) {
    let key = tokens[i];
    let value = null;
    if (key.startsWith('--') && key.includes('=')) {
      const split = key.indexOf('=');
      value = key.slice(split + 1);
      key = key.slice(0, split);
    }
    const flag = FLAGS[key];
    if (!flag) return { error: `unknown flag: ${key}`, options };
    if (flag === 'help') {
      options.help = true;
    } else if (flag === 'quote') {
      options.quote = true;
    } else if (flag === 'no-quote') {
      options.quote = false;
    } else if (flag === 'sound') {
      options.sound = true;
    } else if (flag === 'caption') {
      if (value === null) {
        const next = tokens[++i];
        if (next === undefined || next.startsWith('-')) {
          return { error: `${key} requires a value`, options };
        }
        value = next;
      }
      options.caption = value;
    }
  }
  return { options };
}
