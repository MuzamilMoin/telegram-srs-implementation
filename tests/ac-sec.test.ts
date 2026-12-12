import assert from 'node:assert/strict';
import { test } from 'node:test';
import { code, setup } from './helpers.js';

type T = Awaited<ReturnType<typeof setup>>;
const open = async (t: T) => {
  const a = await t.user();
  const b = await t.user();
  const c = await t.app.secret.request(a.id, 'pa', b.id, '0a1b2c');
  const r = await t.app.secret.accept(b.id, 'pb', c.id, '3d4e5f', 'fp1');
  return { a, b, id: c.id as number, r };
};

test('AC-SEC-01.1/.2: Start a secret chat', async () => {
  const t = await setup();
  // .1 request and accept make the chat ready
  const { r } = await open(t);
  assert.equal(r.state, 'ready');
  // .2 invalid DH value; blocked by the other user
  const a = await t.user();
  const b = await t.user();
  assert.equal(await code(t.app.secret.request(a.id, 'pa', b.id, '00')), 'DH_G_A_INVALID');
  await t.app.profile.block(b.id, a.id);
  assert.equal(await code(t.app.secret.request(a.id, 'pa', b.id, '0a1b2c')), 'USER_IS_BLOCKED');
  await t.close();
});

test('AC-SEC-02.1/.2: Secret chat bound to one device', async () => {
  const t = await setup();
  const { a, b, id } = await open(t);
  // .1 sent from device pa, received on pb, acknowledged and deleted
  const qts = await t.app.secret.send(a.id, 'pa', id, Buffer.from('cipher').toString('base64'));
  assert.equal((await t.app.secret.receive(b.id, 'pb', id)).length, 1);
  await t.app.secret.ack(b.id, 'pb', id, qts);
  assert.equal((await t.app.secret.receive(b.id, 'pb', id)).length, 0);
  // .2 another device of the same user
  assert.equal(await code(t.app.secret.receive(b.id, 'laptop', id)), 'ENCRYPTION_ID_INVALID');
  await t.close();
});

test('AC-SEC-03.1/.2: Self-destruct timer', async () => {
  const t = await setup();
  const { a, b, id } = await open(t);
  // .1 the peer is told
  await t.app.secret.setTtl(a.id, 'pa', id, 60);
  assert.equal((t.app.ctx.bus.sentTo(b.id, 'encryptedService') as any[]).filter((u) => u.action === 'setMessageTTL').length, 1);
  // .2 out of range; chat not yet accepted
  assert.equal(await code(t.app.secret.setTtl(a.id, 'pa', id, 604801)), 'TTL_PERIOD_INVALID');
  assert.equal(await code(t.app.secret.setTtl(a.id, 'pa', id, -1)), 'TTL_PERIOD_INVALID');
  const x = await t.user();
  const y = await t.user();
  const pending = await t.app.secret.request(x.id, 'px', y.id, '0a1b2c');
  assert.equal(await code(t.app.secret.setTtl(x.id, 'px', pending.id, 60)), 'ENCRYPTION_DECLINED');
  await t.close();
});

test('AC-SEC-04.1/.2: Screenshot notice', async () => {
  const t = await setup();
  const { a, b, id } = await open(t);
  // .1 the peer gets a screenshot notice
  await t.app.secret.screenshot(b.id, 'pb', id);
  assert.equal((t.app.ctx.bus.sentTo(a.id, 'encryptedService') as any[]).filter((u) => u.action === 'screenshotMessages').length, 1);
  // .2 a discarded chat
  await t.app.secret.discard(a.id, id);
  assert.equal(await code(t.app.secret.screenshot(b.id, 'pb', id)), 'ENCRYPTION_DECLINED');
  await t.close();
});

test('AC-SEC-05.1/.2: Server keeps only ciphertext, then nothing', async () => {
  const t = await setup();
  const { a, b, id } = await open(t);
  const before = (await t.db.one('SELECT count(*)::int AS n FROM messages'))!.n;
  // .1 stored only as ciphertext in the queue, no message row
  const qts = await t.app.secret.send(a.id, 'pa', id, Buffer.from('opaque').toString('base64'));
  const q = await t.db.all('SELECT bytes FROM encrypted_queue WHERE chat_id=$1', [id]);
  assert.deepEqual(q.map((r) => r.bytes), [Buffer.from('opaque').toString('base64')]);
  assert.equal((await t.db.one('SELECT count(*)::int AS n FROM messages'))!.n, before);
  // .2 after the ack the server keeps no copy
  await t.app.secret.ack(b.id, 'pb', id, qts);
  assert.equal((await t.db.one('SELECT count(*)::int AS n FROM encrypted_queue WHERE chat_id=$1', [id]))!.n, 0);
  await t.close();
});
