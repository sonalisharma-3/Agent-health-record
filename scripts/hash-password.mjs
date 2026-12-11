// Asks for a password without showing it and prints its scrypt hash, for ADMIN_PASSWORD_HASH. The password itself
// is never written anywhere.
import { hashPassword } from '../server/lib/accounts.mjs';

function ask(label) {
  return new Promise((resolve, reject) => {
    const input = process.stdin; const out = process.stderr; let text = '';
    if (!input.isTTY) { let all = ''; input.setEncoding('utf8'); input.on('data', (d) => { all += d; }); input.on('end', () => resolve(all.split('\n')[0].replace(/\r$/, ''))); return; }
    out.write(label); input.setRawMode(true); input.resume(); input.setEncoding('utf8');
    const done = (err) => { input.setRawMode(false); input.pause(); input.removeListener('data', onData); out.write('\n'); if (err) reject(err); else resolve(text); };
    const onData = (chunk) => { for (const ch of chunk) { if (ch === '\r' || ch === '\n') return done(); if (ch === '\u0003') return done(new Error('Cancelled')); if (ch === '\u007f' || ch === '\b') text = text.slice(0, -1); else if (ch >= ' ') text += ch; } };
    input.on('data', onData);
  });
}
try {
  const one = await ask('Admin password (not shown): ');
  if (one.length < 12) { console.error('Use at least 12 characters.'); process.exit(1); }
  if (process.stdin.isTTY) { const two = await ask('Again: '); if (one !== two) { console.error('The two entries differ.'); process.exit(1); } }
  console.log(await hashPassword(one));
} catch (err) { console.error(err.message); process.exit(1); }
