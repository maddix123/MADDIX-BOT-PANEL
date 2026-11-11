/**
 * Keeps rolling snapshots of the WhatsApp credentials on every successful
 * connection, OUTSIDE the session folder so no restart/logout path can destroy
 * them. Restoring a login then becomes a copy, not a re-pair.
 */
const fs = require('fs');
const path = require('path');

function snapshotSession(sessionDir = './session', keep = 5) {
  try {
    const creds = path.join(sessionDir, 'creds.json');
    if (!fs.existsSync(creds)) return null;
    const base = path.dirname(path.resolve(sessionDir));
    const outDir = path.join(base, '.session-backups');
    fs.mkdirSync(outDir, { recursive: true });

    const me = JSON.parse(fs.readFileSync(creds, 'utf8')).me || {};
    const who = (me.id || 'unknown').split('@')[0].split(':')[0];
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dest = path.join(outDir, `creds-${who}-${stamp}.json`);
    fs.copyFileSync(creds, dest);

    // prune to the newest `keep` snapshots
    const all = fs.readdirSync(outDir).filter(f => f.startsWith('creds-')).sort();
    while (all.length > keep) {
      try { fs.unlinkSync(path.join(outDir, all.shift())); } catch (_) {}
    }
    return dest;
  } catch (_) {
    return null;
  }
}

module.exports = { snapshotSession };
