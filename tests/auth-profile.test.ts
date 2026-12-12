import { test } from 'node:test';
import assert from 'node:assert/strict';
import { code, setup } from './helpers.js';

test('login code: wrong code is rejected, code expires after 5 minutes', async () => {
  const t = await setup();
  const { codeHash } = await t.app.auth.sendCode('+15550001111');
  assert.equal(await code(t.app.auth.signIn('+15550001111', codeHash, '99999x')), 'PHONE_CODE_INVALID');
  t.clock.advance(301e3);
  assert.equal(await code(t.app.auth.signIn('+15550001111', codeHash, t.sms.sent.get('+15550001111')!)), 'PHONE_CODE_EXPIRED');
  await t.close();
});

test('login code: at most 5 codes per phone per hour, invalid phone rejected', async () => {
  const t = await setup();
  for (let i = 0; i < 5; i++) await t.app.auth.sendCode('+15550002222');
  assert.equal(await code(t.app.auth.sendCode('+15550002222')), 'FLOOD_WAIT');
  assert.equal(await code(t.app.auth.sendCode('12345')), 'PHONE_NUMBER_INVALID');
  t.clock.advance(3601e3);
  assert.equal(await code(t.app.auth.sendCode('+15550002222')), 'OK');
  await t.close();
});

test('two-step verification: password needed after the code, wrong password rejected', async () => {
  const t = await setup();
  const u = await t.user();
  await t.app.auth.setPassword(u.id, 'secret-pass', 'pet');
  const { codeHash } = await t.app.auth.sendCode(u.phone);
  const r: any = await t.app.auth.signIn(u.phone, codeHash, t.sms.sent.get(u.phone)!);
  assert.equal(r.passwordNeeded, true);
  assert.equal(r.hint, 'pet');
  assert.equal(await code(t.app.auth.checkPassword(r.loginToken, 'wrong')), 'PASSWORD_HASH_INVALID');
  const s: any = await t.app.auth.checkPassword(r.loginToken, 'secret-pass');
  assert.equal(await t.app.auth.authenticate(s.token), u.id);
  await t.close();
});

test('sessions: a session younger than 24 h cannot terminate the others', async () => {
  const t = await setup();
  const u = await t.user();
  assert.equal(await code(t.app.auth.terminateOthers(u.token)), 'FRESH_RESET_AUTHORISATION_FORBIDDEN');
  t.clock.advance(86401e3);
  assert.equal(await code(t.app.auth.terminateOthers(u.token)), 'OK');
  await t.app.auth.logout(u.token);
  assert.equal(await code(t.app.auth.authenticate(u.token)), 'AUTH_KEY_UNREGISTERED');
  await t.close();
});

test('account TTL: only 30/90/180/365 days accepted; inactive accounts are deleted', async () => {
  const t = await setup();
  const u = await t.user();
  assert.equal(await code(t.app.auth.setAccountTtl(u.id, 45)), 'TTL_DAYS_INVALID');
  await t.app.auth.setAccountTtl(u.id, 30);
  t.clock.advance(31 * 86400e3);
  await t.app.auth.deleteInactive();
  assert.equal(await t.db.one('SELECT 1 FROM users WHERE id=$1', [u.id]), undefined);
  await t.close();
});

test('profile: bio 70 free / 140 Premium; usernames unique and well-formed', async () => {
  const t = await setup();
  const free = await t.user();
  const prem = await t.user('P', true);
  const bio = 'x'.repeat(100);
  assert.equal(await code(t.app.profile.updateProfile(free.id, { bio })), 'ABOUT_TOO_LONG');
  assert.equal(await code(t.app.profile.updateProfile(prem.id, { bio })), 'OK');
  assert.equal(await code(t.app.profile.setUsername(free.id, 'ab')), 'USERNAME_INVALID');
  await t.app.profile.setUsername(free.id, 'alice_test');
  assert.equal(await code(t.app.profile.setUsername(prem.id, 'Alice_Test')), 'USERNAME_OCCUPIED');
  assert.equal(await code(t.app.profile.resolveUsername('nobody_here')), 'USERNAME_NOT_OCCUPIED');
  await t.close();
});

test('privacy: phone number hidden from non-contacts by default', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  const seen: any = await t.app.profile.getProfile(b.id, a.id);
  assert.ok(!seen.phone);
  await t.app.profile.addContact(a.id, b.id);
  const seen2: any = await t.app.profile.getProfile(b.id, a.id);
  assert.equal(seen2.phone, a.phone);
  await t.close();
});
