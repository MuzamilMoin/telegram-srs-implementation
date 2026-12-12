import { test } from 'node:test';
import assert from 'node:assert/strict';
import { code, setup } from './helpers.js';

test('message text: empty and over 4096 characters rejected; random_id makes sending idempotent', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  assert.equal(await code(t.app.messages.send(a.id, b.id, { text: '' })), 'MESSAGE_EMPTY');
  assert.equal(await code(t.app.messages.send(a.id, b.id, { text: 'x'.repeat(4097) })), 'MESSAGE_TOO_LONG');
  const m1 = await t.app.messages.send(a.id, b.id, { text: 'hi', randomId: 42 });
  const m2 = await t.app.messages.send(a.id, b.id, { text: 'hi', randomId: 42 });
  assert.equal(m1.id, m2.id);
  assert.ok(t.app.ctx.bus.sentTo(b.id, 'newMessage').length === 1);
  await t.close();
});

test('blocking: a blocked user cannot message the blocker', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  await t.app.profile.block(b.id, a.id);
  assert.notEqual(await code(t.app.messages.send(a.id, b.id, { text: 'hi' })), 'OK');
  await t.app.profile.unblock(b.id, a.id);
  assert.equal(await code(t.app.messages.send(a.id, b.id, { text: 'hi' })), 'OK');
  await t.close();
});

test('edit: only the author, and only within 48 hours', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  const m = await t.app.messages.send(a.id, b.id, { text: 'v1' });
  assert.equal(await code(t.app.messages.edit(b.id, m.peer_id, m.id, 'hack')), 'MESSAGE_AUTHOR_REQUIRED');
  assert.equal(await code(t.app.messages.edit(a.id, m.peer_id, m.id, 'v1')), 'MESSAGE_NOT_MODIFIED');
  await t.app.messages.edit(a.id, m.peer_id, m.id, 'v2');
  t.clock.advance(48 * 3600e3 + 1000);
  assert.equal(await code(t.app.messages.edit(a.id, m.peer_id, m.id, 'v3')), 'MESSAGE_EDIT_TIME_EXPIRED');
  await t.close();
});

test('scheduled messages are published by the job when due', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  const m = await t.app.messages.send(a.id, b.id, { text: 'later', scheduleDate: new Date(+t.clock.now() + 3600e3) });
  assert.equal((await t.app.messages.history(b.id, m.peer_id)).length, 0);
  t.clock.advance(3601e3);
  await t.app.runJobs();
  assert.equal((await t.app.messages.history(b.id, m.peer_id)).length, 1);
  await t.close();
});

test('auto-delete timer: only 1 day / 1 week / 1 month; messages vanish after the period', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  const first = await t.app.messages.send(a.id, b.id, { text: 'start' });
  assert.equal(await code(t.app.messages.setHistoryTtl(a.id, b.id, 3600)), 'TTL_PERIOD_INVALID');
  await t.app.messages.setHistoryTtl(a.id, b.id, 86400);
  await t.app.messages.send(a.id, b.id, { text: 'ephemeral' });
  t.clock.advance(86401e3);
  await t.app.runJobs();
  const texts = (await t.app.messages.history(b.id, first.peer_id)).map((m) => m.text);
  assert.ok(texts.includes('start'));
  assert.ok(!texts.includes('ephemeral'));
  await t.close();
});

test('reactions: 1 free / 3 Premium per message; past the limit the oldest is replaced; custom needs Premium', async () => {
  const t = await setup();
  const a = await t.user();
  const p = await t.user('P', true);
  const m = await t.app.messages.send(a.id, p.id, { text: 'react' });
  await t.app.messages.react(a.id, m.peer_id, m.id, ['👍', '❤']);
  const mine = await t.db.all('SELECT reaction FROM reactions WHERE peer_id=$1 AND msg_id=$2 AND user_id=$3', [m.peer_id, m.id, a.id]);
  assert.deepEqual(mine.map((r) => r.reaction), ['❤']);
  assert.equal(await code(t.app.messages.react(a.id, m.peer_id, m.id, ['custom:1'])), 'PREMIUM_ACCOUNT_REQUIRED');
  assert.equal(await code(t.app.messages.react(p.id, m.peer_id, m.id, ['👍', '❤', '🔥'])), 'OK');
  await t.close();
});

test('delete for me hides only for the deleter; revoke deletes for both', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  const m1 = await t.app.messages.send(a.id, b.id, { text: 'one' });
  const m2 = await t.app.messages.send(a.id, b.id, { text: 'two' });
  await t.app.messages.delete(a.id, m1.peer_id, [m1.id], false);
  await t.app.messages.delete(a.id, m2.peer_id, [m2.id], true);
  assert.deepEqual((await t.app.messages.history(a.id, m1.peer_id)).map((m) => m.text), []);
  assert.deepEqual((await t.app.messages.history(b.id, m1.peer_id)).map((m) => m.text), ['one']);
  await t.close();
});
