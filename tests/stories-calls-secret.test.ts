import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { code, setup } from './helpers.js';

const photo = { kind: 'photo', mime: 'image/jpeg' } as any;

test('stories: 3 per day free, non-24 h periods Premium, expired stories are hidden', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  await t.app.profile.addContact(b.id, a.id);
  const media = await t.app.media.upload(a.id, Buffer.from('img'), photo);
  assert.equal(await code(t.app.stories.post(a.id, { mediaId: media.id, periodHours: 48 })), 'PREMIUM_ACCOUNT_REQUIRED');
  const s = await t.app.stories.post(a.id, { mediaId: media.id });
  await t.app.stories.post(a.id, { mediaId: media.id });
  await t.app.stories.post(a.id, { mediaId: media.id });
  assert.equal(await code(t.app.stories.post(a.id, { mediaId: media.id })), 'STORIES_TOO_MUCH');
  assert.equal((await t.app.stories.feed(b.id)).length, 3);
  t.clock.advance(24 * 3600e3 + 1000);
  assert.equal(await code(t.app.stories.view(b.id, s.id)), 'STORY_NOT_FOUND');
  await t.close();
});

test('channel stories need a boost; boosts are Premium-only', async () => {
  const t = await setup();
  const owner = await t.user();
  const fan = await t.user('Fan', true);
  const free = await t.user();
  const ch = await t.app.groups.createChannel(owner.id, { title: 'C' });
  const media = await t.app.media.upload(owner.id, Buffer.from('img'), photo);
  assert.equal(await code(t.app.stories.post(owner.id, { mediaId: media.id, channelId: ch.id })), 'BOOSTS_REQUIRED');
  assert.equal(await code(t.app.stories.boost(free.id, ch.id)), 'PREMIUM_ACCOUNT_REQUIRED');
  assert.equal((await t.app.stories.boost(fan.id, ch.id)).level, 1);
  assert.equal(await code(t.app.stories.post(owner.id, { mediaId: media.id, channelId: ch.id })), 'OK');
  await t.close();
});

test('giveaway: winners drawn at the end date get Premium', async () => {
  const t = await setup();
  const owner = await t.user();
  const sub = await t.user();
  const ch = await t.app.groups.createChannel(owner.id, { title: 'C' });
  await t.app.groups.join(sub.id, { link: (await t.app.groups.exportInvite(owner.id, ch.id)).link });
  assert.equal(await code(t.app.stories.createGiveaway(owner.id, ch.id, { prize: 'premium', months: 5, quantity: 1, untilDate: new Date(+t.clock.now() + 3600e3) })), 'CONSTRAINT_VIOLATION');
  await t.app.stories.createGiveaway(owner.id, ch.id, { prize: 'premium', months: 3, quantity: 1, untilDate: new Date(+t.clock.now() + 3600e3) });
  t.clock.advance(3601e3);
  await t.app.runJobs();
  const u = await t.db.one('SELECT premium_until FROM users WHERE id=$1', [sub.id]);
  assert.ok(new Date(u!.premium_until) > t.clock.now());
  await t.close();
});

test('calls: the key hash must match g_a; unanswered calls become missed', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  const gA = 'abc123';
  const call = await t.app.calls.request(a.id, b.id, createHash('sha256').update(gA).digest('hex'), false);
  assert.equal(await code(t.app.calls.request(a.id, b.id, 'h', false)), 'USER_BUSY');
  await t.app.calls.accept(b.id, call.id, 'gb');
  assert.equal(await code(t.app.calls.confirm(a.id, call.id, 'tampered', 'fp')), 'CALL_PROTOCOL_HASH_INVALID');
  assert.equal(await code(t.app.calls.confirm(a.id, call.id, gA, 'fp')), 'OK');
  await t.app.calls.discard(a.id, call.id);
  const c2 = await t.app.calls.request(a.id, b.id, 'h2', false);
  t.clock.advance(61e3);
  await t.app.runJobs();
  const row = await t.db.one('SELECT state, reason FROM phone_calls WHERE id=$1', [c2.id]);
  assert.equal(row!.reason, 'missed');
  await t.close();
});

test('secret chats are bound to the device that created them', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  const sc = await t.app.secret.request(a.id, 'phone-a', b.id, '0a1b2c');
  assert.equal(await code(t.app.secret.send(a.id, 'phone-a', sc.id, 'Y2lwaGVy')), 'ENCRYPTION_DECLINED');
  await t.app.secret.accept(b.id, 'phone-b', sc.id, '3d4e5f', 'fp');
  assert.equal(await code(t.app.secret.send(a.id, 'laptop-a', sc.id, 'Y2lwaGVy')), 'ENCRYPTION_ID_INVALID');
  await t.app.secret.send(a.id, 'phone-a', sc.id, 'Y2lwaGVy');
  assert.equal((await t.app.secret.receive(b.id, 'phone-b', sc.id)).length, 1);
  await t.close();
});
