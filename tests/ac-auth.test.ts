import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import { AccountManager } from '../src/client/AccountManager.js';
import { code, setup } from './helpers.js';

type T = Awaited<ReturnType<typeof setup>>;
const login = async (t: T, phone: string) => {
  const { codeHash } = await t.app.auth.sendCode(phone);
  return { codeHash, res: (await t.app.auth.signIn(phone, codeHash, t.sms.sent.get(phone)!)) as any };
};

test('AC-AUTH-01.1/.2: Log in with phone number and one-time code', async () => {
  const t = await setup();
  const u = await t.user();
  // .1 success
  const { res } = await login(t, u.phone);
  assert.equal(await t.app.auth.authenticate(res.token), u.id);
  // .2 wrong code, expired code
  const a = await t.app.auth.sendCode(u.phone);
  const right = t.sms.sent.get(u.phone)!;
  assert.equal(await code(t.app.auth.signIn(u.phone, a.codeHash, right === '00000' ? '11111' : '00000')), 'PHONE_CODE_INVALID');
  t.clock.advance(301e3);
  assert.equal(await code(t.app.auth.signIn(u.phone, a.codeHash, right)), 'PHONE_CODE_EXPIRED');
  // .2 sixth code in an hour, invalid phone
  const p = '+15550001111';
  for (let i = 0; i < 5; i++) await t.app.auth.sendCode(p);
  assert.equal(await code(t.app.auth.sendCode(p)), 'FLOOD_WAIT');
  assert.equal(await code(t.app.auth.sendCode('12345')), 'PHONE_NUMBER_INVALID');
  await t.close();
});

test('AC-AUTH-02.1/.2: Two-step verification password', async () => {
  const t = await setup();
  const u = await t.user();
  await t.app.auth.setPassword(u.id, 'correct horse', 'horse');
  // .1 success
  const { res } = await login(t, u.phone);
  assert.equal(res.passwordNeeded, true);
  assert.equal(res.hint, 'horse');
  // .2 wrong password
  assert.equal(await code(t.app.auth.checkPassword(res.loginToken, 'wrong')), 'PASSWORD_HASH_INVALID');
  const s = await t.app.auth.checkPassword(res.loginToken, 'correct horse');
  assert.equal(await t.app.auth.authenticate(s.token), u.id);
  // .2 five wrong codes lock the code
  const { codeHash } = await t.app.auth.sendCode(u.phone);
  const right = t.sms.sent.get(u.phone)!;
  const wrong = right === '00000' ? '11111' : '00000';
  for (let i = 0; i < 5; i++) assert.equal(await code(t.app.auth.signIn(u.phone, codeHash, wrong)), 'PHONE_CODE_INVALID');
  assert.equal(await code(t.app.auth.signIn(u.phone, codeHash, right)), 'FLOOD_WAIT');
  await t.close();
});

test('AC-AUTH-03.1/.2: Log in with a passkey', async () => {
  const t = await setup();
  const u = await t.user();
  const key = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  await t.app.auth.registerPasskey(u.id, 'pk', key.publicKey.export({ type: 'spki', format: 'pem' }).toString());
  const sig = (c: string, n: number) => sign('sha256', Buffer.from(`${c}.${n}`), key.privateKey).toString('base64url');
  // .1 success
  const c1 = (await t.app.auth.passkeyChallenge()).challenge;
  const s = await t.app.auth.loginWithPasskey({ id: 'pk', challenge: c1, signCount: 1, signature: sig(c1, 1) });
  assert.equal(await t.app.auth.authenticate(s.token), u.id);
  // .2 reused challenge, sign count not increasing
  assert.equal(await code(t.app.auth.loginWithPasskey({ id: 'pk', challenge: c1, signCount: 2, signature: sig(c1, 2) })), 'PASSKEY_INVALID');
  const c2 = (await t.app.auth.passkeyChallenge()).challenge;
  assert.equal(await code(t.app.auth.loginWithPasskey({ id: 'pk', challenge: c2, signCount: 1, signature: sig(c2, 1) })), 'PASSKEY_INVALID');
  await t.close();
});

test('AC-AUTH-04.1/.2: Several accounts in one app', async () => {
  const t = await setup();
  const [a, b, c, d, e] = [await t.user(), await t.user(), await t.user(), await t.user(), await t.user('Prem', true)];
  const m = new AccountManager();
  // .1 three accounts, switch, the active token authenticates
  m.add({ userId: a.id, token: a.token, premium: false });
  m.add({ userId: b.id, token: b.token, premium: false });
  m.add({ userId: c.id, token: c.token, premium: false });
  m.switchTo(b.id);
  assert.equal(await t.app.auth.authenticate(m.active()!.token), b.id);
  // .2 a 4th free account is refused; with Premium the 4th is allowed and the 5th refused
  assert.throws(() => m.add({ userId: d.id, token: d.token, premium: false }), { code: 'ACCOUNTS_TOO_MUCH' });
  m.add({ userId: e.id, token: e.token, premium: true });
  assert.equal(m.list().length, 4);
  assert.throws(() => m.add({ userId: d.id, token: d.token, premium: false }), { code: 'ACCOUNTS_TOO_MUCH' });
  await t.close();
});

test('AC-AUTH-05.1/.2: Account self-destruct period', async () => {
  const t = await setup();
  const idle = await t.user();
  const active = await t.user();
  // .2 invalid period
  assert.equal(await code(t.app.auth.setAccountTtl(idle.id, 45)), 'TTL_DAYS_INVALID');
  // .1 inactive 31 days with a 30-day period is deleted
  await t.app.auth.setAccountTtl(idle.id, 30);
  await t.app.auth.setAccountTtl(active.id, 30);
  t.clock.advance(31 * 86400e3);
  await login(t, active.phone);
  assert.equal(await t.app.auth.deleteInactive(), 1);
  assert.equal(await t.db.one('SELECT 1 FROM users WHERE id=$1', [idle.id]), undefined);
  // .2 the active user is kept
  assert.ok(await t.db.one('SELECT 1 FROM users WHERE id=$1', [active.id]));
  await t.close();
});

test('AC-AUTH-06.1/.2: Manage active sessions', async () => {
  const t = await setup();
  const u = await t.user();
  const { res: other } = await login(t, u.phone);
  // .2 a fresh session cannot terminate others
  assert.equal(await code(t.app.auth.terminateOthers(other.token)), 'FRESH_RESET_AUTHORISATION_FORBIDDEN');
  // .1 after 24 h it can; the other token stops working
  t.clock.advance(25 * 3600e3);
  assert.equal((await t.app.auth.sessions(u.id)).length, 2);
  assert.equal(await t.app.auth.terminateOthers(u.token), 1);
  assert.equal(await code(t.app.auth.authenticate(other.token)), 'AUTH_KEY_UNREGISTERED');
  await t.close();
});

test('AC-AUTH-07.1/.2: Public username', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  // .1 set and resolve
  await t.app.profile.setUsername(a.id, 'alice_dev');
  assert.equal((await t.app.profile.resolveUsername('alice_dev')).peerId, a.id);
  // .2 taken, invalid
  assert.equal(await code(t.app.profile.setUsername(b.id, 'alice_dev')), 'USERNAME_OCCUPIED');
  assert.equal(await code(t.app.profile.setUsername(b.id, 'ab')), 'USERNAME_INVALID');
  await t.close();
});

test('AC-AUTH-08.1/.2: Collectible usernames', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  await t.db.all('INSERT INTO usernames (username, peer_id, collectible) VALUES ($1,$2,true)', ['rareone', a.id]);
  // .1 owner activates it and it resolves
  await t.app.profile.toggleCollectible(a.id, 'rareone', true);
  assert.equal((await t.app.profile.resolveUsername('rareone')).peerId, a.id);
  // .2 someone else cannot
  assert.equal(await code(t.app.profile.toggleCollectible(b.id, 'rareone', false)), 'USERNAME_NOT_OWNED');
  await t.close();
});

test('AC-AUTH-09.1/.2: Profile photo or video', async () => {
  const t = await setup();
  const u = await t.user();
  const img = Buffer.from('jpeg-bytes').toString('base64');
  // .1 photo, and a 10 s video
  assert.ok((await t.app.profile.setPhoto(u.id, img)).id);
  assert.ok((await t.app.profile.setPhoto(u.id, img, true, 10)).id);
  // .2 11 s video, empty data
  assert.equal(await code(t.app.profile.setPhoto(u.id, img, true, 11)), 'VIDEO_TOO_LONG');
  assert.equal(await code(t.app.profile.setPhoto(u.id, '')), 'PHOTO_INVALID');
  await t.close();
});

test('AC-AUTH-10.1/.2: Bio and birthday', async () => {
  const t = await setup();
  const u = await t.user();
  const p = await t.user('P', true);
  // .1 70-char bio and birthday
  await t.app.profile.updateProfile(u.id, { bio: 'b'.repeat(70), birthday: '1999-04-01' });
  const row = (await t.db.one('SELECT bio FROM users WHERE id=$1', [u.id]))!;
  assert.equal(row.bio.length, 70);
  // .2 71 chars free; Premium 140 ok, 141 not
  assert.equal(await code(t.app.profile.updateProfile(u.id, { bio: 'b'.repeat(71) })), 'ABOUT_TOO_LONG');
  await t.app.profile.updateProfile(p.id, { bio: 'b'.repeat(140) });
  assert.equal(await code(t.app.profile.updateProfile(p.id, { bio: 'b'.repeat(141) })), 'ABOUT_TOO_LONG');
  await t.close();
});

test('AC-AUTH-11.1/.2: Personal channel on the profile', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  const pub = await t.app.groups.createChannel(a.id, { title: 'Blog' });
  await t.app.profile.setUsername(a.id, 'ablog', pub.id);
  const priv = await t.app.groups.createChannel(a.id, { title: 'Private' });
  const theirs = await t.app.groups.createChannel(b.id, { title: 'Theirs' });
  await t.app.profile.setUsername(b.id, 'theirblog', theirs.id);
  // .1 own public channel is shown
  await t.app.profile.setPersonalChannel(a.id, pub.id);
  assert.equal(Number((await t.app.profile.getProfile(b.id, a.id) as any).personalChannelId), pub.id);
  // .2 private or someone else's channel
  assert.equal(await code(t.app.profile.setPersonalChannel(a.id, priv.id)), 'CHANNEL_INVALID');
  assert.equal(await code(t.app.profile.setPersonalChannel(a.id, theirs.id)), 'CHANNEL_INVALID');
  await t.close();
});
