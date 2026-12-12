import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { PasscodeLock } from '../src/client/Passcode.js';
import { code, setup } from './helpers.js';

const h = (s: string) => createHash('sha256').update(s).digest('hex');

test('AC-PRV-01.1/.2: Privacy settings', async () => {
  const t = await setup();
  const me = await t.user();
  const friend = await t.user();
  const vip = await t.user();
  const ex = await t.user();
  await t.app.profile.addContact(me.id, friend.id);
  await t.app.profile.addContact(me.id, ex.id);
  // .1 phone: contacts, plus always vip, never ex
  await t.app.profile.setPrivacy(me.id, 'phone', 'contacts', [vip.id], [ex.id]);
  const phone = async (v: number) => (await t.app.profile.getProfile(v, me.id) as any).phone;
  assert.equal(await phone(friend.id), me.phone);
  assert.equal(await phone(vip.id), me.phone);
  assert.equal(await phone(ex.id), null);
  // .2 messages cannot be "nobody"; unknown key is a CHECK violation
  assert.equal(await code(t.app.profile.setPrivacy(me.id, 'messages', 'nobody')), 'PRIVACY_VALUE_INVALID');
  assert.notEqual(await code(t.app.profile.setPrivacy(me.id, 'shoe_size', 'nobody')), 'OK');
  await t.close();
});

test('AC-PRV-02.1/.2: Passcode lock', async () => {
  let now = 0;
  const lock = new PasscodeLock(() => now);
  // .2 no passcode set; invalid auto-lock
  assert.throws(() => lock.unlock('1234'), { code: 'PASSCODE_NOT_SET' });
  assert.throws(() => lock.set('1234', 120), { code: 'AUTO_LOCK_INVALID' });
  // .1 locks after 60 s idle; right passcode unlocks, wrong one does not
  lock.set('1234', 60);
  now += 61e3;
  assert.equal(lock.isLocked(), true);
  assert.equal(lock.unlock('0000'), false);
  assert.equal(lock.unlock('1234'), true);
  assert.equal(lock.isLocked(), false);
  assert.notEqual(lock.stored(), '1234');
});

test('AC-PRV-03.1/.2: Default auto-delete timer', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  // .1 new chats inherit 1 day; messages are purged after it
  await t.app.profile.setSettings(a.id, { defaultHistoryTtl: 86400 });
  const { chat: g } = await t.app.groups.createGroup(a.id, 'G', [b.id]);
  const m = await t.app.messages.send(a.id, g.id, { text: 'gone tomorrow' });
  assert.equal(m.ttl_period, 86400);
  t.clock.advance(86401e3);
  await t.app.messages.purgeExpired();
  assert.equal((await t.db.one('SELECT deleted FROM messages WHERE peer_id=$1 AND id=$2', [m.peer_id, m.id]))!.deleted, true);
  // .2 2 days is not an allowed period
  assert.equal(await code(t.app.profile.setSettings(a.id, { defaultHistoryTtl: 172800 })), 'TTL_PERIOD_INVALID');
  await t.close();
});

test('AC-PRV-04.1/.2: Block and unblock', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  // .2 blocked: no messages or calls
  await t.app.profile.block(b.id, a.id);
  assert.equal(await code(t.app.messages.send(a.id, b.id, { text: 'hi' })), 'USER_IS_BLOCKED');
  assert.equal(await code(t.app.calls.request(a.id, b.id, h('1'))), 'USER_IS_BLOCKED');
  // .1 unblocked: messaging works again
  await t.app.profile.unblock(b.id, a.id);
  assert.equal(await code(t.app.messages.send(a.id, b.id, { text: 'hi' })), 'OK');
  await t.close();
});

test('AC-PRV-05.1/.2: Peer-to-peer calls setting', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  const call = async (x: number, y: number, s: string) => {
    const c = await t.app.calls.request(x, y, h(s));
    await t.app.calls.accept(y, c.id, 'gb');
    const r = await t.app.calls.confirm(x, c.id, s, 'fp');
    await t.app.calls.discard(x, c.id);
    return r.connection;
  };
  // .1 default: direct connection
  assert.equal(await call(a.id, b.id, 'g1'), 'p2p');
  // .2 callee sets p2p = nobody: the call goes through a relay so the IP is hidden
  await t.app.profile.setPrivacy(b.id, 'p2p', 'nobody');
  assert.equal(await call(a.id, b.id, 'g2'), 'relay');
  await t.close();
});
