/**
 * Two QR-flow adaptations over the pairing code Baileys 7.3.1 ships.
 *
 * Upstream merged WhiskeySockets/Baileys #2749 (pre-login ACKs take `creds.me?.id`) and #2765
 * (companion_reg_refresh rotates only the advertisement secret and re-renders the current QR), so
 * this patcher no longer carries either. What upstream still does not do:
 *
 *  - once creds.me is set (a pairing code was requested, or the device is registered) the QR timer
 *    stops. Upstream keeps rotating refs until the pool runs out and then ends the socket with
 *    'QR refs attempts ended' — while the phone is still entering the code. Here it never does.
 *  - a new pair-device flow clears the QR timer left by the flow before it, so two rotation chains
 *    cannot run at once and spend the ref pool twice as fast.
 *
 * Sources: https://github.com/WhiskeySockets/Baileys/pull/2749 (3868667)
 *          https://github.com/WhiskeySockets/Baileys/pull/2765 (4f263f0)
 * Retire when an upstream release stops the QR timer at creds.me itself.
 * All shapes are checked before writing. Unknown or partially patched trees fail.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { writeFileAtomic } = require('./atomic-write');
const DEFAULT_BAILEYS = path.join(__dirname, '..', 'node_modules', '@whiskeysockets', 'baileys');

const GUARD_FIND = String.raw`        const genPairQR = () => {
            if (!ws.isOpen) {
                return;
            }
            const refNode = refNodes.shift();`;
const GUARD_REPLACE = String.raw`        const genPairQR = () => {
            // OpenWA: once creds.me is set (a pairing code was requested, or the device registered),
            // stop the QR timer. Upstream keeps rotating until the ref pool runs out and then ends
            // the socket with 'QR refs attempts ended' — while the phone is still entering the code.
            if (!ws.isOpen || creds.me) {
                return;
            }
            const refNode = refNodes.shift();`;

const TIMER_FIND = String.raw`            qrMs = qrTimeout || 20000; // shorter subsequent qrs
            renderQR(currentRef);
        };
        genPairQR();
    });`;
const TIMER_REPLACE = String.raw`            qrMs = qrTimeout || 20000; // shorter subsequent qrs
            renderQR(currentRef);
        };
        // OpenWA: a new pair-device flow clears the QR timer left by the flow before it, so two
        // rotation chains cannot run at once and spend the ref pool twice as fast.
        clearTimeout(qrTimer);
        genPairQR();
    });`;

const FILE = 'lib/Socket/socket.js';
const SITES = [
  [GUARD_FIND, GUARD_REPLACE],
  [TIMER_FIND, TIMER_REPLACE],
];

function classify(dir) {
  const file = path.join(dir, FILE);
  let source;
  try {
    source = fs.readFileSync(file, 'utf8');
  } catch (error) {
    // No library on disk: nothing to patch (self-disabling), but the prepared build must fail.
    error.partial = false;
    throw error;
  }
  const counts = SITES.map(([find, replace]) => ({
    find: source.split(find).length - 1,
    replace: source.split(replace).length - 1,
  }));
  const state = counts.every(c => c.replace === 1 && c.find === 0)
    ? 'applied'
    : counts.every(c => c.find === 1 && c.replace === 0)
      ? 'pristine'
      : 'unknown';
  return { file, source, state };
}

function isApplied(dir = DEFAULT_BAILEYS) {
  try {
    return classify(dir).state === 'applied';
  } catch {
    return true;
  }
}

function applyPairingPatch(dir = DEFAULT_BAILEYS) {
  const { file, source, state } = classify(dir);
  if (state === 'applied') return { skipped: true };
  if (state !== 'pristine') {
    const error = Error(
      'Unknown or partially patched Baileys pairing shape; no files written. ' +
        'Re-evaluate the QR-timer adaptations against the installed release.',
    );
    error.partial = false;
    throw error;
  }
  // One file, written atomically: a failed write or rename leaves the target as it was.
  writeFileAtomic(file, SITES.reduce((text, [find, replace]) => text.replace(find, replace), source));
  return { skipped: false };
}

function run(dir = DEFAULT_BAILEYS, bestEffort = process.argv.includes('--best-effort')) {
  try {
    const result = applyPairingPatch(dir);
    console.log(
      'patch-baileys-pairing: ' +
        (result.skipped ? 'already applied' : 'applied QR-timer stop and pair-device timer clear'),
    );
  } catch (error) {
    if (bestEffort && !error.partial) {
      console.warn('patch-baileys-pairing: skipped: ' + error.message);
      return 0;
    }
    console.error('patch-baileys-pairing: ' + error.message);
    return 1;
  }
  return 0;
}
if (require.main === module) process.exitCode = run();
module.exports = { applyPairingPatch, isApplied, run, SITES, GUARD_FIND, GUARD_REPLACE, TIMER_FIND, TIMER_REPLACE };
