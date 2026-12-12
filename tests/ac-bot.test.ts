import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BotService } from '../src/services/bots.js';
import { code, setup } from './helpers.js';

test('AC-BOT-01.1/.2: Create a bot', async () => {
  const t = await setup();
  const o = await t.user();
  // .1 token works
  const { botId, token } = await t.app.bots.create(o.id, 'Helper', 'helper_bot');
  assert.equal(await t.app.bots.authenticate(token), botId);
  // .2 username must end in "bot"; at most 20 bots per owner
  assert.equal(await code(t.app.bots.create(o.id, 'X', 'helper')), 'BOT_USERNAME_INVALID');
  for (let i = 2; i <= 20; i++) await t.app.bots.create(o.id, `B${i}`, `b${i}_bot`);
  assert.equal(await code(t.app.bots.create(o.id, 'B21', 'b21_bot')), 'BOTS_TOO_MUCH');
  await t.close();
});

test('AC-BOT-02.1/.2: Receive updates by webhook', async () => {
  const t = await setup();
  const o = await t.user();
  const { botId } = await t.app.bots.create(o.id, 'Hook', 'hook_bot');
  // .2 not HTTPS
  assert.equal(await code(t.app.bots.setWebhook(botId, 'http://example.com/hook')), 'BAD_WEBHOOK');
  // .1 the update is POSTed after commit with the secret header
  await t.app.bots.setWebhook(botId, 'https://example.com/hook', 'tok3n');
  await t.app.messages.send(o.id, botId, { text: '/start' });
  await t.db.idle();
  assert.equal(t.http.calls.length, 1);
  assert.equal(t.http.calls[0].headers['X-Telegram-Bot-Api-Secret-Token'], 'tok3n');
  // .2 long polling is off while a webhook is set
  assert.equal(await code(t.app.bots.getUpdates(botId)), 'WEBHOOK_ACTIVE');
  await t.close();
});

test('AC-BOT-03.1/.2: Commands and privacy mode', async () => {
  const t = await setup();
  const o = await t.user();
  const { botId } = await t.app.bots.create(o.id, 'Cmd', 'cmd_bot');
  // .1 commands saved; in a group only commands reach a privacy-mode bot
  await t.app.bots.setCommands(botId, [{ command: 'start', description: 'Start' }]);
  assert.equal((await t.app.bots.getCommands(botId)).length, 1);
  const g = await t.app.groups.createChannel(o.id, { title: 'G', megagroup: true });
  await t.app.groups.addMember(o.id, g.id, botId);
  await t.app.messages.send(o.id, g.id, { text: 'chatter' });
  await t.app.messages.send(o.id, g.id, { text: '/start' });
  assert.deepEqual(((await t.app.bots.getUpdates(botId)) as any[]).map((u) => u.message.text), ['/start']);
  // .2 invalid command name or description
  assert.equal(await code(t.app.bots.setCommands(botId, [{ command: 'Bad-Name', description: 'x' }])), 'BOT_COMMAND_INVALID');
  assert.equal(await code(t.app.bots.setCommands(botId, [{ command: 'ok', description: '' }])), 'BOT_COMMAND_DESCRIPTION_INVALID');
  await t.close();
});

test('AC-BOT-04.1/.2: Inline bots', async () => {
  const t = await setup();
  const o = await t.user();
  const u = await t.user();
  const { botId } = await t.app.bots.create(o.id, 'Gif', 'gif_bot');
  // .1 the query reaches the bot; the chosen result is sent "via" the bot
  const q = await t.app.bots.inlineQuery(u.id, 'gif_bot', 'cats');
  assert.equal(((await t.app.bots.getUpdates(botId)) as any[])[0].inline_query.id, q);
  await t.app.bots.answerInlineQuery(q, [{ id: '1', text: 'cat.gif' }]);
  const m = await t.app.bots.sendInlineResult(u.id, o.id, botId, 'cat.gif');
  assert.equal(Number(m.via_bot_id), botId);
  // .2 unknown bot; more than 50 results
  assert.equal(await code(t.app.bots.inlineQuery(u.id, 'nobody_bot', 'x')), 'BOT_INVALID');
  assert.equal(await code(t.app.bots.answerInlineQuery(q, Array.from({ length: 51 }, (_, i) => ({ id: String(i) })))), 'RESULTS_TOO_MUCH');
  await t.close();
});

test('AC-BOT-05.1/.2: Mini Apps and payments', async () => {
  const t = await setup();
  const o = await t.user();
  const u = await t.user();
  const { botId, token } = await t.app.bots.create(o.id, 'Shop', 'shop_bot');
  const now = String(Math.floor(+t.clock.now() / 1000));
  const data = BotService.signInitData(token, { auth_date: now, user: '{"id":7}' });
  // .1 valid initData; invoice paid
  assert.equal(t.app.bots.validateInitData(token, data).user, '{"id":7}');
  const link = await t.app.payments.createInvoiceLink(botId, 'Pizza', 'order-1', 30);
  await t.app.payments.buyStars(u.id, 'apple', 'stars:100:shop1');
  await t.app.payments.payInvoice(u.id, link);
  assert.equal(await t.app.payments.balance(u.id), 70);
  // .2 tampered, expired, not enough Stars
  const v = (f: () => unknown) => code(Promise.resolve().then(f));
  assert.equal(await v(() => t.app.bots.validateInitData(token, data.replace('id%22%3A7', 'id%22%3A8'))), 'WEBAPP_DATA_INVALID');
  const poor = await t.user();
  assert.equal(await code(t.app.payments.payInvoice(poor.id, link)), 'BALANCE_TOO_LOW');
  t.clock.advance(86401e3);
  assert.equal(await v(() => t.app.bots.validateInitData(token, data)), 'WEBAPP_DATA_EXPIRED');
  await t.close();
});

test('AC-BOT-06.1/.2: Business hours and location', async () => {
  const t = await setup();
  const shop = await t.user('Shop', true);
  const free = await t.user();
  // .1 hours and location saved; open/closed computed in the shop's time zone
  await t.app.business.setLocation(shop.id, '1 Main St', 51.5, -0.1);
  await t.app.business.setBusinessHours(shop.id, [{ start: 0, end: 60 }], 'UTC');
  const p = (await t.app.business.profile(shop.id))!;
  assert.equal(p.address, '1 Main St');
  assert.equal(t.app.business.isOpen(p, t.clock.now()), false);
  await t.app.business.setBusinessHours(shop.id, [{ start: 0, end: 7 * 1440 }], 'UTC');
  assert.equal(t.app.business.isOpen((await t.app.business.profile(shop.id))!, t.clock.now()), true);
  // .2 overlapping hours; free account
  assert.equal(await code(t.app.business.setBusinessHours(shop.id, [{ start: 0, end: 120 }, { start: 60, end: 180 }], 'UTC')), 'BUSINESS_WORK_HOURS_INVALID');
  assert.equal(await code(t.app.business.setLocation(free.id, 'x')), 'PREMIUM_ACCOUNT_REQUIRED');
  await t.close();
});

test('AC-BOT-07.1/.2: Greeting and away messages', async () => {
  const t = await setup();
  const shop = await t.user('Shop', true);
  const cust = await t.user();
  // .1 greeting once; away message at most once per 3 h while closed
  await t.app.business.setGreeting(shop.id, { text: 'Welcome!' });
  await t.app.business.setAwayMessage(shop.id, { text: 'Closed' });
  await t.app.business.setBusinessHours(shop.id, [{ start: 0, end: 60 }], 'UTC');
  const m = await t.app.messages.send(cust.id, shop.id, { text: 'hi' });
  await t.app.messages.send(cust.id, shop.id, { text: 'hello?' });
  const auto = (await t.app.messages.history(cust.id, m.peer_id)).filter((x) => x.from_id === shop.id).map((x) => x.text).sort();
  assert.deepEqual(auto, ['Closed', 'Welcome!']);
  // .2 invalid inactivity period; empty away text
  assert.equal(await code(t.app.business.setGreeting(shop.id, { text: 'x', noActivityDays: 5 })), 'BUSINESS_GREETING_INVALID');
  assert.equal(await code(t.app.business.setAwayMessage(shop.id, { text: '' })), 'BUSINESS_AWAY_INVALID');
  await t.close();
});

test('AC-BOT-08.1/.2: Quick replies', async () => {
  const t = await setup();
  const shop = await t.user('Shop', true);
  const cust = await t.user();
  // .1 one shortcut sends both messages
  await t.app.business.saveQuickReply(shop.id, 'prices', ['Coffee 3', 'Tea 2']);
  const sent = await t.app.business.sendQuickReply(shop.id, cust.id, 'prices');
  assert.deepEqual(sent.map((m) => m.text), ['Coffee 3', 'Tea 2']);
  // .2 more than 20 messages; unknown shortcut
  assert.equal(await code(t.app.business.saveQuickReply(shop.id, 'big', Array.from({ length: 21 }, (_, i) => `m${i}`))), 'QUICK_REPLY_MESSAGES_INVALID');
  assert.equal(await code(t.app.business.sendQuickReply(shop.id, cust.id, 'nope')), 'SHORTCUT_INVALID');
  await t.close();
});

test('AC-BOT-09.1/.2: Connect a bot to a business account', async () => {
  const t = await setup();
  const shop = await t.user('Shop', true);
  const cust = await t.user();
  const { botId } = await t.app.bots.create(shop.id, 'Desk', 'desk_bot');
  // .2 unknown bot; reply without the reply right
  assert.equal(await code(t.app.business.connectBot(shop.id, 999999, true)), 'BOT_INVALID');
  await t.app.business.connectBot(shop.id, botId, false);
  assert.equal(await code(t.app.business.botReply(botId, shop.id, cust.id, 'hi')), 'BUSINESS_CONNECTION_INVALID');
  // .1 customer messages reach the bot; it replies for the business
  await t.app.business.connectBot(shop.id, botId, true);
  await t.app.messages.send(cust.id, shop.id, { text: 'order status?' });
  const ups = (await t.app.bots.getUpdates(botId)) as any[];
  assert.equal(ups.find((u) => u.business_message).business_message.text, 'order status?');
  const r = await t.app.business.botReply(botId, shop.id, cust.id, 'Shipped');
  assert.equal(Number(r.via_bot_id), botId);
  await t.close();
});
