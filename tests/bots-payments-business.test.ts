import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BotService } from '../src/services/bots.js';
import { code, setup } from './helpers.js';

test('bots: username must end in "bot"; a bot cannot start a chat; updates by long polling', async () => {
  const t = await setup();
  const owner = await t.user();
  assert.equal(await code(t.app.bots.create(owner.id, 'X', 'helperx')), 'BOT_USERNAME_INVALID');
  const { botId, token } = await t.app.bots.create(owner.id, 'Helper', 'helper_bot');
  assert.equal(await t.app.bots.authenticate(token), botId);
  assert.equal(await code(t.app.bots.authenticate(token + 'x')), 'BOT_TOKEN_INVALID');
  assert.equal(await code(t.app.bots.sendMessage(botId, owner.id, 'hi')), 'BOT_CANT_INITIATE');
  await t.app.messages.send(owner.id, botId, { text: '/start' });
  const ups: any[] = await t.app.bots.getUpdates(botId);
  assert.equal(ups[0].message.text, '/start');
  assert.equal(await code(t.app.bots.sendMessage(botId, owner.id, 'welcome')), 'OK');
  assert.equal((await t.app.bots.getUpdates(botId, ups[0].update_id + 1)).length, 0);
  await t.close();
});

test('bot privacy mode: in groups only commands and mentions reach the bot', async () => {
  const t = await setup();
  const owner = await t.user();
  const { botId } = await t.app.bots.create(owner.id, 'G', 'group_bot');
  const g = await t.app.groups.createChannel(owner.id, { title: 'G', megagroup: true });
  await t.app.groups.addMember(owner.id, g.id, botId);
  await t.app.messages.send(owner.id, g.id, { text: 'just chatting' });
  await t.app.messages.send(owner.id, g.id, { text: '/help' });
  await t.app.messages.send(owner.id, g.id, { text: 'hey @group_bot' });
  const texts = ((await t.app.bots.getUpdates(botId)) as any[]).map((u) => u.message.text);
  assert.deepEqual(texts, ['/help', 'hey @group_bot']);
  await t.close();
});

test('webhook: HTTPS only, secret header sent, getUpdates disabled, failed update dropped after 5 attempts', async () => {
  const t = await setup();
  const owner = await t.user();
  const { botId } = await t.app.bots.create(owner.id, 'W', 'hook_bot');
  assert.equal(await code(t.app.bots.setWebhook(botId, 'http://example.com/hook')), 'BAD_WEBHOOK');
  assert.equal(await code(t.app.bots.setWebhook(botId, 'https://example.com:8080/hook')), 'BAD_WEBHOOK');
  await t.app.bots.setWebhook(botId, 'https://example.com/hook', 's3cret');
  assert.equal(await code(t.app.bots.getUpdates(botId)), 'WEBHOOK_ACTIVE');
  await t.app.messages.send(owner.id, botId, { text: '/start' });
  await t.db.idle();
  assert.equal(t.http.calls.length, 1);
  assert.equal(t.http.calls[0].headers['X-Telegram-Bot-Api-Secret-Token'], 's3cret');
  t.http.status = 500;
  await t.app.messages.send(owner.id, botId, { text: 'again' });
  await t.db.idle();
  await t.app.runJobs();
  assert.equal(t.http.calls.length, 2, 'no retry before the 2^attempt backoff');
  for (let i = 1; i <= 4; i++) { t.clock.advance(2 ** i * 1000); await t.app.runJobs(); }
  assert.equal(t.http.calls.length, 6);
  assert.equal((await t.db.all('SELECT 1 FROM bot_updates WHERE bot_id=$1', [botId])).length, 0);
  await t.close();
});

test('Mini App initData: valid signature accepted, tampered or older than 24 h rejected', async () => {
  const t = await setup();
  const owner = await t.user();
  const { token } = await t.app.bots.create(owner.id, 'App', 'miniapp_bot');
  const authDate = String(Math.floor(+t.clock.now() / 1000));
  const data = BotService.signInitData(token, { auth_date: authDate, user: '{"id":1}' });
  assert.equal(t.app.bots.validateInitData(token, data).user, '{"id":1}');
  assert.equal(await code(Promise.resolve().then(() => t.app.bots.validateInitData(token, data.replace('id%22%3A1', 'id%22%3A2')))), 'WEBAPP_DATA_INVALID');
  t.clock.advance(86401e3);
  assert.equal(await code(Promise.resolve().then(() => t.app.bots.validateInitData(token, data))), 'WEBAPP_DATA_EXPIRED');
  await t.close();
});

test('Stars: store receipt credited once; invoice paid in XTR; refund only once; no negative balance', async () => {
  const t = await setup();
  const buyer = await t.user();
  const dev = await t.user();
  const { botId } = await t.app.bots.create(dev.id, 'Shop', 'shop_bot');
  assert.equal(await code(t.app.payments.buyStars(buyer.id, 'apple', 'bogus')), 'RECEIPT_INVALID');
  assert.equal(await t.app.payments.buyStars(buyer.id, 'apple', 'stars:100:r1'), 100);
  assert.equal(await code(t.app.payments.buyStars(buyer.id, 'apple', 'stars:100:r1')), 'RECEIPT_DUPLICATE');
  const link = await t.app.payments.createInvoiceLink(botId, 'Sword', 'item-1', 60);
  const { chargeId } = await t.app.payments.payInvoice(buyer.id, link);
  assert.equal(await t.app.payments.balance(buyer.id), 40);
  assert.equal(await t.app.payments.balance(botId), 60);
  const ups: any[] = await t.app.bots.getUpdates(botId);
  assert.equal(ups.at(-1).message.successful_payment.total_amount, 60);
  assert.equal(await code(t.app.payments.payInvoice(buyer.id, link)), 'BALANCE_TOO_LOW');
  await t.app.payments.refund(botId, buyer.id, chargeId);
  assert.equal(await t.app.payments.balance(buyer.id), 100);
  assert.equal(await code(t.app.payments.refund(botId, buyer.id, chargeId)), 'CHARGE_ALREADY_REFUNDED');
  await t.close();
});

test('Premium bought with a receipt; paid media unlocked once', async () => {
  const t = await setup();
  const creator = await t.user();
  const fan = await t.user();
  await t.app.payments.buyPremium(fan.id, 'google', 'premium:1:r9');
  assert.equal(await code(t.app.payments.toggleHideSponsored(fan.id, true)), 'OK');
  const item = await t.app.media.upload(creator.id, Buffer.from('pic'), { kind: 'photo', mime: 'image/jpeg' } as any);
  const paid = await t.app.media.createPaidMedia(creator.id, [item.id], 10);
  assert.equal(await code(t.app.media.download(fan.id, item.id)), 'PAYMENT_REQUIRED');
  assert.equal(await code(t.app.payments.purchasePaidMedia(fan.id, paid.id)), 'BALANCE_TOO_LOW');
  await t.app.payments.buyStars(fan.id, 'google', 'stars:50:r10');
  await t.app.payments.purchasePaidMedia(fan.id, paid.id);
  assert.equal(await code(t.app.media.download(fan.id, item.id)), 'OK');
  assert.equal(await code(t.app.payments.purchasePaidMedia(fan.id, paid.id)), 'MEDIA_ALREADY_PURCHASED');
  await t.close();
});

test('business: Premium only; greeting to a new customer; away message once per 3 h outside hours; hours must not overlap', async () => {
  const t = await setup();
  const free = await t.user();
  const shop = await t.user('Shop', true);
  const cust = await t.user();
  assert.equal(await code(t.app.business.setGreeting(free.id, { text: 'hi' })), 'PREMIUM_ACCOUNT_REQUIRED');
  await t.app.business.setGreeting(shop.id, { text: 'Welcome!' });
  await t.app.business.setAwayMessage(shop.id, { text: 'We are closed' });
  await t.app.business.setBusinessHours(shop.id, [{ start: 0, end: 60 }], 'UTC'); // test clock: Monday 10:00 UTC, closed
  const m = await t.app.messages.send(cust.id, shop.id, { text: 'hello?' });
  await t.app.messages.send(cust.id, shop.id, { text: 'anyone?' });
  const fromShop = (await t.app.messages.history(cust.id, m.peer_id)).filter((x) => x.from_id === shop.id).map((x) => x.text).sort();
  assert.deepEqual(fromShop, ['We are closed', 'Welcome!']);
  t.clock.advance(3 * 3600e3);
  await t.app.messages.send(cust.id, shop.id, { text: 'still closed?' });
  const away = (await t.app.messages.history(cust.id, m.peer_id)).filter((x) => x.text === 'We are closed');
  assert.equal(away.length, 2);
  assert.equal(await code(t.app.business.setBusinessHours(shop.id, [{ start: 0, end: 120 }, { start: 60, end: 180 }], 'UTC')), 'BUSINESS_WORK_HOURS_INVALID');
  await t.close();
});
