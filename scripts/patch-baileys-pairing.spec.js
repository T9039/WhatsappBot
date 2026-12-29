'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  applyPairingPatch,
  isApplied,
  run,
  GUARD_FIND,
  GUARD_REPLACE,
  TIMER_FIND,
  TIMER_REPLACE,
} = require('./patch-baileys-pairing');

/** One pristine 7.3.1 socket.js carrying both QR-flow sites, each exactly once. */
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-pairing-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'lib/Socket'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'lib/Socket/socket.js'),
    '// before\n' + GUARD_FIND + '// middle\n' + TIMER_FIND + '// after\n',
  );
  return dir;
}
const socket = dir => path.join(dir, 'lib/Socket/socket.js');

test('applies both sites once and stands down only on the complete result', t => {
  const dir = fixture(t);
  assert.equal(isApplied(dir), false);
  assert.deepEqual(applyPairingPatch(dir), { skipped: false });
  assert.equal(isApplied(dir), true);
  const patched = fs.readFileSync(socket(dir), 'utf8');
  assert.ok(patched.includes(GUARD_REPLACE));
  assert.ok(patched.includes(TIMER_REPLACE));
  assert.ok(!patched.includes(GUARD_FIND));
  const before = patched;
  assert.deepEqual(applyPairingPatch(dir), { skipped: true });
  assert.equal(fs.readFileSync(socket(dir), 'utf8'), before);
});
for (const variant of ['unknown', 'partial', 'duplicate'])
  test('refuses ' + variant + ' trees before the file is written', t => {
    const dir = fixture(t);
    fs.writeFileSync(
      socket(dir),
      variant === 'unknown'
        ? 'changed upstream code'
        : variant === 'partial'
          ? // site 1 already replaced, site 2 still pristine: not a whole patch
            GUARD_FIND.replace(GUARD_FIND, GUARD_REPLACE) + '// middle\n' + TIMER_FIND
          : GUARD_FIND + '// middle\n' + GUARD_FIND + '// after\n',
    );
    const before = fs.readFileSync(socket(dir), 'utf8');
    assert.throws(() => applyPairingPatch(dir), /Unknown or partially patched/);
    assert.equal(isApplied(dir), false);
    assert.equal(fs.readFileSync(socket(dir), 'utf8'), before);
  });
test('missing dependency fails the prepared build instead of reporting a patch', t => {
  const dir = fixture(t);
  fs.rmSync(socket(dir));
  assert.throws(() => applyPairingPatch(dir));
  assert.equal(isApplied(dir), true);
});
test('best-effort skips unknown shapes but refuses them without the flag', t => {
  const dir = fixture(t);
  fs.writeFileSync(socket(dir), 'unknown upstream shape');
  assert.equal(run(dir, true), 0);
  assert.equal(run(dir, false), 1);
});
test('best-effort skips a missing library, strict fails it', t => {
  const dir = fixture(t);
  fs.rmSync(socket(dir));
  assert.equal(run(dir, true), 0);
  assert.equal(run(dir, false), 1);
});
test('best-effort skips and changes nothing when a validated patch cannot be written', t => {
  const dir = fixture(t);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to.endsWith('socket.js')) throw new Error('rename failed');
    return rename(from, to);
  });
  assert.equal(run(dir, true), 0);
  assert.equal(run(dir, false), 1);
  assert.equal(isApplied(dir), false);
  const after = fs.readFileSync(socket(dir), 'utf8');
  assert.ok(after.includes(GUARD_FIND));
  assert.ok(after.includes(TIMER_FIND));
  // the atomic write cleans its temporary file up even when the rename fails
  assert.deepEqual(
    fs.readdirSync(path.dirname(socket(dir))).filter(entry => entry.endsWith('.tmp')),
    [],
  );
});
