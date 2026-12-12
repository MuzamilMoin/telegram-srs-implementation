import assert from 'node:assert/strict';
import { test } from 'node:test';
import { code, setup } from './helpers.js';

test('BR Stars withdrawal: only Stars held for 21 days can be withdrawn; balance never goes negative', async () => {
  const t = await setup();
  const a = await t.user();
  await t.app.payments.buyStars(a.id, 'apple', 'stars:100:w1');
  assert.equal(await code(t.app.payments.withdraw(a.id, 50)), 'BALANCE_TOO_LOW');
  t.clock.advance(20 * 86400e3);
  assert.equal(await code(t.app.payments.withdraw(a.id, 50)), 'BALANCE_TOO_LOW');
  t.clock.advance(2 * 86400e3);
  assert.equal((await t.app.payments.withdraw(a.id, 50)).available, 50);
  assert.equal(await t.app.payments.balance(a.id), 50);
  assert.equal(await code(t.app.payments.withdraw(a.id, 51)), 'BALANCE_TOO_LOW');
  await t.close();
});

test('BR boosts: Premium only; a boost lasts 1 year from when it is applied', async () => {
  const t = await setup();
  const owner = await t.user();
  const fan = await t.user('Fan', true);
  const free = await t.user();
  const ch = await t.app.groups.createChannel(owner.id, { title: 'C' });
  assert.equal(await code(t.app.stories.boost(free.id, ch.id)), 'PREMIUM_ACCOUNT_REQUIRED');
  await t.app.stories.boost(fan.id, ch.id);
  const b = (await t.db.one('SELECT expires_at FROM boosts WHERE user_id=$1', [fan.id]))!;
  assert.equal(+new Date(b.expires_at) - +t.clock.now(), 365 * 86400e3);
  await t.close();
});

test('BR sponsored messages: only in public broadcast channels with at least 1000 subscribers', async () => {
  const t = await setup();
  const owner = await t.user();
  const reader = await t.user();
  const ch = await t.app.groups.createChannel(owner.id, { title: 'Big news' });
  await t.db.all('INSERT INTO sponsored_messages (text, url) VALUES ($1,$2)', ['Try our app', 'https://ad.example']);
  assert.equal((await t.app.payments.sponsoredFor(reader.id, ch.id)).length, 0);
  await t.db.all('UPDATE channels SET participants_count=1000 WHERE id=$1', [ch.id]);
  assert.equal((await t.app.payments.sponsoredFor(reader.id, ch.id)).length, 0);
  await t.app.profile.setUsername(owner.id, 'bignews', ch.id);
  assert.equal((await t.app.payments.sponsoredFor(reader.id, ch.id))[0].text, 'Try our app');
  await t.close();
});
