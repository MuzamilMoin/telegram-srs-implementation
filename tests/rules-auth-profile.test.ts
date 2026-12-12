import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import { canSee } from '../src/services/context.js';
import { code, setup } from './helpers.js';

test('BR passkey: login fails with a bad signature, a reused challenge or a sign count that does not increase', async () => {
  const t = await setup();
  const u = await t.user();
  const key = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const other = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  assert.equal(await code(t.app.auth.registerPasskey(u.id, 'pk1', 'not a key')), 'PASSKEY_INVALID');
  await t.app.auth.registerPasskey(u.id, 'pk1', key.publicKey.export({ type: 'spki', format: 'pem' }).toString(), 'laptop');
  const signed = (k: typeof key, challenge: string, n: number) => sign('sha256', Buffer.from(`${challenge}.${n}`), k.privateKey).toString('base64url');
  const c1 = (await t.app.auth.passkeyChallenge()).challenge;
  assert.equal(await code(t.app.auth.loginWithPasskey({ id: 'pk1', challenge: c1, signCount: 1, signature: signed(other, c1, 1) })), 'PASSKEY_INVALID');
  const c2 = (await t.app.auth.passkeyChallenge()).challenge;
  const s = await t.app.auth.loginWithPasskey({ id: 'pk1', challenge: c2, signCount: 1, signature: signed(key, c2, 1) });
  assert.equal(await t.app.auth.authenticate(s.token), u.id);
  assert.equal(await code(t.app.auth.loginWithPasskey({ id: 'pk1', challenge: c2, signCount: 2, signature: signed(key, c2, 2) })), 'PASSKEY_INVALID');
  const c3 = (await t.app.auth.passkeyChallenge()).challenge;
  assert.equal(await code(t.app.auth.loginWithPasskey({ id: 'pk1', challenge: c3, signCount: 1, signature: signed(key, c3, 1) })), 'PASSKEY_INVALID');
  const c4 = (await t.app.auth.passkeyChallenge()).challenge;
  t.clock.advance(301e3);
  assert.equal(await code(t.app.auth.loginWithPasskey({ id: 'pk1', challenge: c4, signCount: 5, signature: signed(key, c4, 5) })), 'PASSKEY_INVALID');
  await t.close();
});

test('BR password recovery: needs a recovery email; the emailed code removes the password and signs in', async () => {
  const t = await setup();
  const u = await t.user();
  const v = await t.user();
  await t.app.auth.setPassword(u.id, 'forgotten', undefined, undefined, 'me@example.com');
  await t.app.auth.setPassword(v.id, 'no-email');
  assert.equal(await code(t.app.auth.setPassword(v.id, 'x', undefined, 'no-email', 'bad-email')), 'EMAIL_INVALID');
  const login = async (phone: string) => {
    const { codeHash } = await t.app.auth.sendCode(phone);
    return (await t.app.auth.signIn(phone, codeHash, t.sms.sent.get(phone)!)) as any;
  };
  const rv = await login(v.phone);
  assert.equal(await code(t.app.auth.requestPasswordRecovery(rv.loginToken)), 'PASSWORD_RECOVERY_NA');
  const r = await login(u.phone);
  assert.equal(r.passwordNeeded, true);
  assert.equal((await t.app.auth.requestPasswordRecovery(r.loginToken)).emailPattern, 'm***@example.com');
  assert.equal(await code(t.app.auth.recoverPassword(r.loginToken, '000000x')), 'CODE_INVALID');
  const s = await t.app.auth.recoverPassword(r.loginToken, t.sms.sent.get('me@example.com')!);
  assert.equal(await t.app.auth.authenticate(s.token), u.id);
  assert.equal((await login(u.phone)).passwordNeeded, undefined);
  await t.close();
});

test('BR session terminate: a session younger than 24 h cannot end another session; unknown id rejected', async () => {
  const t = await setup();
  const u = await t.user();
  const { codeHash } = await t.app.auth.sendCode(u.phone);
  const second: any = await t.app.auth.signIn(u.phone, codeHash, t.sms.sent.get(u.phone)!);
  const ids = (await t.app.auth.sessions(u.id)).map((s) => s.id);
  assert.equal(ids.length, 2);
  assert.equal(await code(t.app.auth.terminate(second.token, ids[0])), 'FRESH_RESET_AUTHORISATION_FORBIDDEN');
  t.clock.advance(86401e3);
  await t.app.auth.terminate(u.token, ids[1]);
  assert.equal(await code(t.app.auth.authenticate(second.token)), 'AUTH_KEY_UNREGISTERED');
  assert.equal(await code(t.app.auth.terminate(u.token, ids[1])), 'HASH_INVALID');
  assert.equal(t.app.ctx.bus.sentTo(u.id, 'sessionTerminated').length, 1);
  await t.close();
});

test('BR collectible usernames: only an owned collectible can be toggled; the first active username in the order is shown', async () => {
  const t = await setup();
  const u = await t.user();
  await t.app.profile.setUsername(u.id, 'regularname');
  await t.db.all('INSERT INTO usernames (username, peer_id, collectible) VALUES ($1,$2,true)', ['rarename', u.id]);
  assert.equal(await code(t.app.profile.toggleCollectible(u.id, 'regularname', false)), 'USERNAME_NOT_OWNED');
  await t.app.profile.toggleCollectible(u.id, 'rarename', false);
  assert.equal(await code(t.app.profile.resolveUsername('rarename')), 'USERNAME_NOT_OCCUPIED');
  await t.app.profile.toggleCollectible(u.id, 'rarename', true);
  await t.app.profile.reorderUsernames(u.id, ['rarename', 'regularname']);
  assert.equal((await t.app.profile.getProfile(u.id, u.id)).username, 'rarename');
  assert.equal(await code(t.app.profile.reorderUsernames(u.id, ['rarename'])), 'ORDER_INVALID');
  await t.close();
});

test('BR profile video: at most 10 seconds', async () => {
  const t = await setup();
  const u = await t.user();
  assert.equal(await code(t.app.profile.setPhoto(u.id, 'AAAA', true, 11)), 'VIDEO_TOO_LONG');
  assert.equal(await code(t.app.profile.setPhoto(u.id, '', false)), 'PHOTO_INVALID');
  assert.ok((await t.app.profile.setPhoto(u.id, 'AAAA', true, 10)).id > 0);
  await t.close();
});

test('BR personal channel: must be a public broadcast channel the user created', async () => {
  const t = await setup();
  const u = await t.user();
  const ch = await t.app.groups.createChannel(u.id, { title: 'Mine' });
  const mg = await t.app.groups.createChannel(u.id, { title: 'Group', megagroup: true });
  assert.equal(await code(t.app.profile.setPersonalChannel(u.id, ch.id)), 'CHANNEL_INVALID');
  await t.app.profile.setUsername(u.id, 'mypersonalch', ch.id);
  await t.app.profile.setUsername(u.id, 'mygroupchat1', mg.id);
  assert.equal(await code(t.app.profile.setPersonalChannel(u.id, mg.id)), 'CHANNEL_INVALID');
  await t.app.profile.setPersonalChannel(u.id, ch.id);
  assert.equal((await t.app.profile.getProfile(u.id, u.id)).personalChannelId, ch.id);
  await t.close();
});

test('BR account TTL: only 30, 90, 180 or 365 days', async () => {
  const t = await setup();
  const u = await t.user();
  assert.equal(await code(t.app.auth.setAccountTtl(u.id, 45)), 'TTL_DAYS_INVALID');
  assert.equal(await code(t.app.auth.setAccountTtl(u.id, 180)), 'OK');
  await t.close();
});

test('BR privacy: a user blocked by the owner can see none of the owner\'s details', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  await t.app.profile.setPrivacy(a.id, 'phone', 'everybody');
  assert.equal(await canSee(t.app.ctx, b.id, a.id, 'phone'), true);
  await t.app.profile.block(a.id, b.id);
  assert.equal(await canSee(t.app.ctx, b.id, a.id, 'phone'), false);
  await t.close();
});

test('BR last seen is reciprocal: hiding your own last seen hides others\' from you, unless you are Premium', async () => {
  const t = await setup();
  const target = await t.user();
  const hider = await t.user();
  const premiumHider = await t.user('P', true);
  await t.app.profile.setPrivacy(hider.id, 'last_seen', 'nobody');
  await t.app.profile.setPrivacy(premiumHider.id, 'last_seen', 'nobody');
  assert.equal((await t.app.profile.getProfile(hider.id, target.id)).lastSeen, 'recently');
  assert.notEqual((await t.app.profile.getProfile(premiumHider.id, target.id)).lastSeen, 'recently');
  await t.close();
});

test('BR default auto-delete timer: only off, 1 day, 1 week or 1 month; new groups inherit it', async () => {
  const t = await setup();
  const u = await t.user();
  const v = await t.user();
  assert.equal(await code(t.app.profile.setSettings(u.id, { defaultHistoryTtl: 5 })), 'TTL_PERIOD_INVALID');
  await t.app.profile.setSettings(u.id, { defaultHistoryTtl: 86400 });
  const { chat } = await t.app.groups.createGroup(u.id, 'Timed', [v.id]);
  assert.equal(chat.ttl_period, 86400);
  await t.close();
});
