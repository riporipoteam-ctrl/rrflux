// /connect/token grant tests: password (account_id|username|email),
// create_account caps/validation, rotating single-use refresh tokens,
// CF-shaped response + claims (staff/plus/junior/platform).
// Run: node --test auth.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';

const PORT = 18791, BASE = `http://127.0.0.1:${PORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flux-vm-auth-test-'));
const dbPath = path.join(tmp, 't.db');

// Seed like a CF-synced DB: PBKDF2 password hash (worker format, wrapped)
// plus account_blob JSON carrying staff/plus/platform claims.
{
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE accounts(id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL COLLATE NOCASE UNIQUE, display_name TEXT NOT NULL,
    email TEXT NOT NULL COLLATE NOCASE, pass_hash TEXT NOT NULL, created_at INTEGER NOT NULL);
  CREATE TABLE account_blob(account_id INTEGER PRIMARY KEY, data TEXT, avatar TEXT);`);
  const salt = crypto.randomBytes(16);
  const hash = crypto.pbkdf2Sync('hunter2pw', salt, 100000, 32, 'sha256');
  const wrapped = `pbkdf2-sha256$100000$${salt.toString('base64')}$${hash.toString('base64')}`;
  db.prepare('INSERT INTO accounts(id,username,display_name,email,pass_hash,created_at) VALUES(?,?,?,?,?,?)')
    .run(7, 'SeededStaff', 'Seeded Staff', 'staff@example.com', wrapped, Date.now());
  db.prepare('INSERT INTO account_blob VALUES(?,?,?)').run(7, JSON.stringify({
    isDeveloper: true, isModerator: false, canScreenshare: false,
    hasPlus: true, platform: 1, platformId: 'meta-123' }), null);
  db.prepare('INSERT INTO accounts(id,username,display_name,email,pass_hash,created_at) VALUES(?,?,?,?,?,?)')
    .run(8, 'CfOnlyUser', 'CF Only', 'cfonly@example.com', '!replicated-no-login', Date.now());
  db.close();
}
// Stub CF auth: only CfOnlyUser/cfpassword1 verifies.
const cfStub = http.createServer((req, res) => {
  let d = ''; req.on('data', c => d += c); req.on('end', () => {
    const b = new URLSearchParams(d);
    const ok = b.get('username') === 'CfOnlyUser' && b.get('password') === 'cfpassword1';
    res.writeHead(ok ? 200 : 400, { 'content-type': 'application/json' });
    res.end(JSON.stringify(ok ? { access_token: 'cf-token' } : { error: 'invalid_grant' }));
  });
});

let proc;
const form = (body, ip) => fetch(BASE + '/connect/token', { method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded',
    ...(ip ? { 'x-forwarded-for': ip } : {}) },
  body: new URLSearchParams(body).toString() })
  .then(async r => ({ status: r.status, body: await r.json().catch(() => null) }));
const claims = token => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());

before(async () => {
  await new Promise(r => cfStub.listen(18792, '127.0.0.1', r));
  proc = spawn(process.execPath, [new URL('./server.mjs', import.meta.url).pathname], {
    env: { ...process.env, PORT, DB_PATH: dbPath, TRUST_PROXY: '1',
      SEED_PATH: path.join(tmp, 'no-seed.json'), JWT_SECRET: 'test-jwt-secret',
      CF_AUTH_BASE: 'http://127.0.0.1:18792' },
    stdio: ['ignore', 'pipe', 'pipe'] });
  for (let i = 0; i < 50; i++) { try { if ((await fetch(BASE + '/health')).ok) return; } catch {}
    await new Promise(r => setTimeout(r, 100)); }
  throw new Error('server did not start');
});
after(() => { proc?.kill(); cfStub.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('password grant by account_id: PBKDF2 seeded login, CF response + claims', async () => {
  const r = await form({ grant_type: 'password', account_id: '7', password: 'hunter2pw', ver: '2026test' });
  assert.equal(r.status, 200);
  assert.equal(r.body.token_type, 'Bearer'); assert.equal(r.body.expires_in, 86400);
  assert.ok(r.body.refresh_token); assert.ok(r.body.scope.includes('offline_access'));
  assert.equal(r.body.key, '8oQ+e+WQaOBPbEcakhqs3dwZZdOmmyDUmJSD9u4AHMY=');
  const c = claims(r.body.access_token);
  assert.equal(c.sub, '7'); assert.equal(c['rn.ver'], '2026test');
  assert.deepEqual(c.role, ['gameClient', 'developer', 'screenshare']);
  assert.equal(c['rn.plus'], true);
  assert.ok(c.scope.includes('rn.match.write'));
  // PBKDF2 hash was upgraded to scrypt on first good login.
  const db = new DatabaseSync(dbPath, { readOnly: true });
  assert.match(db.prepare('SELECT pass_hash h FROM accounts WHERE id=7').get().h, /^[0-9a-f]+:[0-9a-f]+$/);
  db.close();
  // username + email identifiers still work; wrong password / unknown id
  // share the CF invalid_grant wording; missing identifier is invalid_request.
  assert.equal((await form({ grant_type: 'password', username: 'seededstaff', password: 'hunter2pw' })).status, 200);
  assert.equal((await form({ password: 'hunter2pw', email: 'staff@example.com' })).status, 200);
  const wrong = await form({ grant_type: 'password', account_id: '7', password: 'nope-nope' });
  assert.equal(wrong.status, 400); assert.equal(wrong.body.error, 'invalid_grant');
  assert.equal(wrong.body.error_description, 'invalid account_id or password');
  const unknown = await form({ grant_type: 'password', account_id: '999999', password: 'hunter2pw' });
  assert.deepEqual(unknown.body, wrong.body);
  const missing = await form({ grant_type: 'password', password: 'hunter2pw' });
  assert.equal(missing.status, 400); assert.equal(missing.body.error, 'invalid_request');
});

test('refresh_token grant rotates single-use and takes platform from account', async () => {
  const login = await form({ grant_type: 'password', account_id: '7', password: 'hunter2pw' });
  const first = login.body.refresh_token;
  const refreshed = await form({ grant_type: 'refresh_token', refresh_token: first, platform: '0', platform_id: 'spoof' });
  assert.equal(refreshed.status, 200);
  assert.ok(refreshed.body.refresh_token); assert.notEqual(refreshed.body.refresh_token, first);
  const c = claims(refreshed.body.access_token);
  assert.equal(c.platform, 1); assert.equal(c.platform_id, 'meta-123'); // account, not body
  assert.equal(c['rn.plus'], true);
  // Replay of the consumed token fails; the rotated one works once.
  const replay = await form({ grant_type: 'refresh_token', refresh_token: first });
  assert.equal(replay.status, 400); assert.equal(replay.body.error, 'invalid_grant');
  assert.equal((await form({ grant_type: 'refresh_token', refresh_token: refreshed.body.refresh_token })).status, 200);
  assert.equal((await form({ grant_type: 'refresh_token', refresh_token: 'not-a-token' })).status, 400);
  assert.equal((await form({ grant_type: 'refresh_token' })).status, 400);
});

test('create_account: validation, placeholder username, junior claims, per-IP cap', async () => {
  const ip = '203.0.113.50';
  for (const [body, desc] of [
    [{ username: 'x!' }, 'username must be 3-20 characters of letters, numbers, or underscore'],
    [{ username: 'SeededStaff' }, 'username is already taken'],
    [{ email: 'not-an-email' }, 'invalid email'],
    [{ password: 'short' }, 'password must be at least 6 characters'],
    [{ birthday: '2026-02-30' }, 'invalid birthday'],
    [{ display_name: 'x'.repeat(33) }, 'invalid display name'],
  ]) {
    const r = await form({ grant_type: 'create_account', ...body }, ip);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(r.body.error_description, desc);
  }
  // No username/password posted (real client order): account + tokens,
  // placeholder username, locked password (password grant then refuses).
  const anon = await form({ grant_type: 'create_account' }, ip);
  assert.equal(anon.status, 200); assert.match(anon.body.username, /^player[0-9a-f]{12}$/);
  assert.ok(anon.body.refresh_token);
  assert.equal((await form({ grant_type: 'password', account_id: String(anon.body.accountId),
    password: 'whatever1' })).status, 400);
  // Named + password + under-13 birthday: junior role/privilege claims,
  // and the new credential logs in by account_id.
  const kid = await form({ grant_type: 'create_account', username: 'NewKid1',
    password: 'secret99', birthday: '2020-06-15' }, ip);
  assert.equal(kid.status, 200);
  const kc = claims(kid.body.access_token);
  assert.ok(kc.role.includes('junior'));
  assert.deepEqual(kc['rn.privilege'], ['BanVChat', 'BanRmChat']);
  assert.equal(kc['rn.plus'], undefined);
  assert.equal((await form({ grant_type: 'password', account_id: String(kid.body.accountId),
    password: 'secret99' })).status, 200);
  // Third from this IP passes, fourth hits the CF cap of 3; other IP fine.
  assert.equal((await form({ grant_type: 'create_account', username: 'ThirdOne' }, ip)).status, 200);
  const capped = await form({ grant_type: 'create_account', username: 'FourthOne' }, ip);
  assert.equal(capped.status, 400);
  assert.equal(capped.body.error_description, 'too many accounts created from this network');
  assert.equal((await form({ grant_type: 'create_account', username: 'FourthOne' }, '203.0.113.51')).status, 200);
});

test('cached_login refused without platform proof; unknown grant falls back to password', async () => {
  const cached = await form({ grant_type: 'cached_login', account_id: '7', platform: '1', platform_id: 'meta-123' });
  assert.equal(cached.status, 400); assert.equal(cached.body.error, 'invalid_grant');
  assert.equal((await form({ grant_type: 'nonsense', account_id: '7', password: 'hunter2pw' })).status, 200);
});

test('lane D: sentinel-hash account verifies via CF auth once, then locally', async () => {
  assert.equal((await form({ grant_type: 'password', username: 'CfOnlyUser', password: 'wrongpw1' })).status, 400);
  const ok = await form({ grant_type: 'password', username: 'CfOnlyUser', password: 'cfpassword1' });
  assert.equal(ok.status, 200);
  assert.equal(claims(ok.body.access_token).sub, '8');
  // Hash planted: kill the CF stub, login must still work locally.
  await new Promise(r => cfStub.close(r));
  assert.equal((await form({ grant_type: 'password', username: 'CfOnlyUser', password: 'cfpassword1' })).status, 200);
  assert.equal((await form({ grant_type: 'password', username: 'CfOnlyUser', password: 'wrongpw1' })).status, 400);
});
