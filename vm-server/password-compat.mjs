// Password-hash compatibility: worker (D1) vs vm-server (SQLite).
// Worker: PBKDF2-SHA256, 100k iterations, stored `saltB64:hashB64`
//         (16-byte salt, 32-byte hash) inside account JSON `passwordHash`.
// VM:     scrypt, stored `saltHex:hashHex` (16-byte salt, 64-byte hash).
// These are NOT interchangeable. Imported hashes are stored prefixed
// `pbkdf2-sha256$100000$<saltB64>$<hashB64>` in accounts.pass_hash so login
// can dual-verify and opportunistically rehash to scrypt on first success.
// No player password reset is needed, and no plaintext ever exists.
import crypto from 'node:crypto';

export const LOCKED = '!locked-no-password'; // platform-only accounts
export const isLocked = (h) => !h || h === LOCKED;
export const isPbkdf2 = (h) => typeof h === 'string' && h.startsWith('pbkdf2-sha256$');
export const isScrypt = (h) => typeof h === 'string' && /^[0-9a-f]+:[0-9a-f]+$/i.test(h);

/** Wrap a worker `saltB64:hashB64` hash for storage in vm accounts.pass_hash. */
export function wrapWorkerHash(workerHash) {
  if (!workerHash) return LOCKED;
  if (isPbkdf2(workerHash) || isScrypt(workerHash)) return workerHash;
  const [salt, hash] = String(workerHash).split(':');
  const ok = (s, n) => { try { return Buffer.from(s, 'base64').length === n; } catch { return false; } };
  if (!salt || !hash || !ok(salt, 16) || !ok(hash, 32))
    throw new Error('unrecognised worker password hash format (expected PBKDF2 saltB64:hashB64)');
  return `pbkdf2-sha256$100000$${salt}$${hash}`;
}

export function hashScrypt(pw) {
  const salt = crypto.randomBytes(16);
  return salt.toString('hex') + ':' + crypto.scryptSync(pw, salt, 64).toString('hex');
}

const eq = (a, b) => a.length === b.length && crypto.timingSafeEqual(a, b);

/** Verify against any stored format. Returns {ok, needsRehash}. */
export function verifyPassword(pw, stored) {
  try {
    if (isLocked(stored)) return { ok: false, needsRehash: false };
    if (isPbkdf2(stored)) {
      const [, iter, saltB64, hashB64] = stored.split('$');
      const want = Buffer.from(hashB64, 'base64');
      const got = crypto.pbkdf2Sync(String(pw), Buffer.from(saltB64, 'base64'),
        Number(iter) || 100000, want.length, 'sha256');
      const ok = eq(got, want);
      return { ok, needsRehash: ok }; // upgrade to scrypt after a good login
    }
    if (isScrypt(stored)) {
      const [s, h] = stored.split(':');
      const want = Buffer.from(h, 'hex');
      const got = crypto.scryptSync(String(pw), Buffer.from(s, 'hex'), want.length);
      return { ok: eq(got, want), needsRehash: false };
    }
    return { ok: false, needsRehash: false };
  } catch { return { ok: false, needsRehash: false }; }
}

/**
 * Drop-in replacement for vm-server checkPass + login rehash:
 *   const { ok, needsRehash } = verifyPassword(pw, a.pass_hash);
 *   if (!ok) return null;
 *   if (needsRehash) db.prepare('UPDATE accounts SET pass_hash=? WHERE id=?')
 *                      .run(hashScrypt(pw), a.id);
 */
