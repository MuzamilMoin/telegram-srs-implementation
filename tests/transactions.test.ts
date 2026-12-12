import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setup } from './helpers.js';

test('TX db.tx: a failure rolls back every write and drops the after-commit work', async () => {
  const t = await setup();
  const u = await t.user();
  let ran = false;
  await assert.rejects(t.db.tx(async () => {
    await t.db.all("UPDATE users SET first_name='Changed' WHERE id=$1", [u.id]);
    await t.db.tx(async () => t.db.all("UPDATE users SET last_name='Nested' WHERE id=$1", [u.id]));
    t.db.afterCommit(() => { ran = true; });
    throw new Error('boom');
  }), /boom/);
  const r = (await t.db.one('SELECT first_name, last_name FROM users WHERE id=$1', [u.id]))!;
  assert.notEqual(r.first_name, 'Changed');
  assert.notEqual(r.last_name, 'Nested');
  assert.equal(ran, false);
  await t.db.tx(async () => { t.db.afterCommit(() => { ran = true; }); });
  assert.equal(ran, true);
  await t.close();
});

test('TX send message: if a step after the insert fails, there is no message, no chat update and no live update', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  t.app.ctx.hooks.onMessage.push(async () => { throw new Error('hook failed'); });
  await assert.rejects(t.app.messages.send(a.id, b.id, { text: 'lost' }), /hook failed/);
  assert.equal((await t.db.all("SELECT 1 FROM messages WHERE text='lost'")).length, 0);
  assert.equal((await t.db.all('SELECT 1 FROM dialogs WHERE user_id IN ($1,$2) AND top_message > 0', [a.id, b.id])).length, 0);
  assert.equal(t.app.ctx.bus.sentTo(b.id, 'newMessage').length, 0);
  await t.close();
});

test('TX invoice payment: if queueing the bot update fails, neither balance changes', async () => {
  const t = await setup();
  const buyer = await t.user();
  const dev = await t.user();
  const { botId } = await t.app.bots.create(dev.id, 'Shop', 'shop_bot');
  await t.app.payments.buyStars(buyer.id, 'apple', 'stars:100:tx1');
  const link = await t.app.payments.createInvoiceLink(botId, 'Sword', 'item-1', 60);
  t.app.bots.notify = async () => { throw new Error('bot down'); };
  await assert.rejects(t.app.payments.payInvoice(buyer.id, link), /bot down/);
  assert.equal(await t.app.payments.balance(buyer.id), 100);
  assert.equal(await t.app.payments.balance(botId), 0);
  await t.close();
});

test('TX create group: if one invited user is invalid, the group and its members are not created', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  await assert.rejects(t.app.groups.createGroup(a.id, 'Ghost', [b.id, 987654321]));
  assert.equal((await t.db.all("SELECT 1 FROM chats WHERE title='Ghost'")).length, 0);
  assert.equal((await t.db.all('SELECT 1 FROM participants WHERE user_id=$1', [b.id])).length, 0);
  await t.close();
});

test('TX invoice payment: the bot webhook is called after commit, so a slow webhook does not hold the payer row lock', async () => {
  const t = await setup();
  const buyer = await t.user();
  const dev = await t.user();
  const { botId } = await t.app.bots.create(dev.id, 'Shop', 'shop_bot');
  await t.app.bots.setWebhook(botId, 'https://shop.example/hook');
  await t.app.payments.buyStars(buyer.id, 'apple', 'stars:100:slow');
  const link = await t.app.payments.createInvoiceLink(botId, 'Sword', 'item-1', 30);
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let started = false;
  const post = t.http.post.bind(t.http);
  t.http.post = async (url, body, headers) => { started = true; await gate; return post(url, body, headers); };
  const first = await t.app.payments.payInvoice(buyer.id, link);
  while (!started) await new Promise((r) => setImmediate(r));
  assert.equal(t.http.calls.length, 0, 'webhook still hanging');
  // The payer row is free: a second payment locks it again and commits while the first webhook still hangs.
  const second = await t.app.payments.payInvoice(buyer.id, link);
  assert.notEqual(second.chargeId, first.chargeId);
  assert.equal(await t.app.payments.balance(buyer.id), 40);
  release();
  await t.db.idle();
  assert.deepEqual(t.http.calls.map((c: any) => c.body.message.successful_payment.total_amount), [30, 30]);
  assert.equal((await t.db.all('SELECT 1 FROM bot_updates WHERE bot_id=$1', [botId])).length, 0);
  await t.close();
});

test('TX after-commit work is dropped when the transaction rolls back: no webhook for a failed payment', async () => {
  const t = await setup();
  const buyer = await t.user();
  const dev = await t.user();
  const { botId } = await t.app.bots.create(dev.id, 'Shop', 'shop_bot');
  await t.app.bots.setWebhook(botId, 'https://shop.example/hook');
  const link = await t.app.payments.createInvoiceLink(botId, 'Sword', 'item-1', 30);
  await assert.rejects(t.app.payments.payInvoice(buyer.id, link));
  await t.db.idle();
  assert.equal(t.http.calls.length, 0);
  await t.close();
});
