import assert from 'node:assert/strict';
import { test } from 'node:test';
import { code, setup } from './helpers.js';

test('AC-PRM-01.1/.2: Subscribe to Premium', async () => {
  const t = await setup();
  const u = await t.user();
  // .1 3 months = +90 days
  const r = await t.app.payments.buyPremium(u.id, 'apple', 'premium:3:r1');
  assert.equal(+r.premiumUntil - +t.clock.now(), 90 * 86400e3);
  assert.equal((await t.app.profile.getProfile(u.id, u.id) as any).premium, true);
  // .2 bad receipt; reused receipt
  assert.equal(await code(t.app.payments.buyPremium(u.id, 'apple', 'junk')), 'RECEIPT_INVALID');
  assert.equal(await code(t.app.payments.buyPremium(u.id, 'apple', 'premium:3:r1')), 'RECEIPT_DUPLICATE');
  await t.close();
});

test('AC-PRM-02.1/.2: 4 GB uploads', async () => {
  const t = await setup();
  const u = await t.user();
  await t.app.payments.buyPremium(u.id, 'apple', 'premium:1:r2');
  // .1 8000 parts for Premium
  assert.ok(await t.app.media.startUpload(u.id, 8000));
  // .2 after Premium ends the free limit applies
  t.clock.advance(31 * 86400e3);
  assert.equal(await code(t.app.media.startUpload(u.id, 8000)), 'FILE_PARTS_INVALID');
  await t.close();
});

test('AC-PRM-03.1/.2: Faster downloads', async () => {
  const t = await setup();
  const p = await t.user('P', true);
  const f = await t.user();
  // .1 Premium: not throttled, more parallel parts
  assert.deepEqual(await t.app.media.downloadLimits(p.id), { partBytes: 512 * 1024, parallelParts: 8, throttled: false });
  // .2 free: throttled
  assert.deepEqual(await t.app.media.downloadLimits(f.id), { partBytes: 512 * 1024, parallelParts: 2, throttled: true });
  await t.close();
});

test('AC-PRM-04.1/.2: Voice-to-text', async () => {
  const t = await setup();
  const p = await t.user('P', true);
  const f = await t.user();
  const voices = [];
  for (let i = 0; i < 3; i++) voices.push(await t.app.media.upload(p.id, Buffer.from(`v${i}`), { kind: 'voice', mime: 'audio/ogg', duration: 2 }));
  // .1 Premium transcribes without a weekly limit
  for (const v of voices) assert.equal(typeof (await t.app.media.transcribe(p.id, v.id)), 'string');
  // .2 the 3rd transcription in a week is refused for a free user
  await t.app.media.transcribe(f.id, voices[0].id);
  await t.app.media.transcribe(f.id, voices[1].id);
  assert.equal(await code(t.app.media.transcribe(f.id, voices[2].id)), 'PREMIUM_ACCOUNT_REQUIRED');
  await t.close();
});

test('AC-PRM-05.1/.2: Translate a whole chat', async () => {
  const t = await setup();
  const p = await t.user('P', true);
  const f = await t.user();
  const m1 = await t.app.messages.send(f.id, p.id, { text: 'hola' });
  const m2 = await t.app.messages.send(f.id, p.id, { text: 'adios' });
  // .1 Premium translates several at once
  assert.equal((await t.app.messages.translate(p.id, m1.peer_id, [m1.id, m2.id], 'en') as string[]).length, 2);
  // .2 free: several at once refused
  assert.equal(await code(t.app.messages.translate(f.id, m1.peer_id, [m1.id, m2.id], 'en')), 'PREMIUM_ACCOUNT_REQUIRED');
  await t.close();
});

test('AC-PRM-06.1/.2: Premium stickers and reactions', async () => {
  const t = await setup();
  const p = await t.user('P', true);
  const f = await t.user();
  const st = await t.app.media.upload(p.id, Buffer.from('st'), { kind: 'sticker', mime: 'image/webp', width: 512, height: 512 });
  await t.app.media.markPremium(st.id);
  // .1 Premium sends a Premium sticker and 3 reactions
  const m = await t.app.messages.send(p.id, f.id, { mediaId: st.id });
  const mine = (r: any[]) => r.reduce((n, x) => n + x.count, 0);
  assert.equal(mine(await t.app.messages.react(p.id, f.id, m.id, ['👍', '❤️', '🔥'])), 3);
  // .2 free: Premium sticker and a 2nd reaction refused
  assert.equal(await code(t.app.messages.send(f.id, p.id, { mediaId: st.id })), 'PREMIUM_ACCOUNT_REQUIRED');
  assert.equal(mine(await t.app.messages.react(f.id, p.id, m.id, ['👍', '❤️'])), 4, 'free keeps 1 of 2: 3 + 1');
  await t.close();
});

test('AC-PRM-07.1/.2: Emoji status and badge', async () => {
  const t = await setup();
  const p = await t.user('P', true);
  const f = await t.user();
  // .1 status saved; the Premium badge shows
  await t.app.profile.setEmojiStatus(p.id, 5368324170671202286);
  assert.ok((await t.db.one('SELECT emoji_status FROM users WHERE id=$1', [p.id]))!.emoji_status);
  assert.equal((await t.app.profile.getProfile(f.id, p.id) as any).premium, true);
  // .2 free user
  assert.equal(await code(t.app.profile.setEmojiStatus(f.id, 1)), 'PREMIUM_ACCOUNT_REQUIRED');
  assert.equal((await t.app.profile.getProfile(p.id, f.id) as any).premium, false);
  await t.close();
});

test('AC-PRM-08.1/.2: Animated profile video', async () => {
  const t = await setup();
  const p = await t.user('P', true);
  const f = await t.user();
  const vid = Buffer.from('mp4').toString('base64');
  // .1 Premium video avatar plays everywhere
  await t.app.profile.setPhoto(p.id, vid, true, 5);
  assert.equal((await t.app.profile.getProfile(f.id, p.id) as any).photo.animated, true);
  // .2 free: first frame only
  await t.app.profile.setPhoto(f.id, vid, true, 5);
  assert.equal((await t.app.profile.getProfile(p.id, f.id) as any).photo.animated, false);
  await t.close();
});

test('AC-PRM-09.1/.2: Telegram Stars', async () => {
  const t = await setup();
  const u = await t.user();
  const owner = await t.user();
  const { botId } = await t.app.bots.create(owner.id, 'Shop', 'star_bot');
  // .1 buy 100, pay 30, 70 left; the bot earns 30
  assert.equal(await t.app.payments.buyStars(u.id, 'google', 'stars:100:s1'), 100);
  await t.app.payments.payInvoice(u.id, await t.app.payments.createInvoiceLink(botId, 'Item', 'p1', 30));
  assert.equal(await t.app.payments.balance(u.id), 70);
  assert.equal(await t.app.payments.balance(botId), 30);
  // .2 receipt reused; withdrawal inside the 21-day hold
  assert.equal(await code(t.app.payments.buyStars(u.id, 'google', 'stars:100:s1')), 'RECEIPT_DUPLICATE');
  assert.equal(await code(t.app.payments.withdraw(botId, 30)), 'BALANCE_TOO_LOW');
  t.clock.advance(22 * 86400e3);
  assert.equal((await t.app.payments.withdraw(botId, 30)).status, 'pending');
  await t.close();
});

test('AC-PRM-10.1/.2: Sponsored messages', async () => {
  const t = await setup();
  const owner = await t.user();
  const reader = await t.user();
  const p = await t.user('P', true);
  const ch = await t.app.groups.createChannel(owner.id, { title: 'News' });
  await t.db.all('UPDATE channels SET participants_count=1000 WHERE id=$1', [ch.id]);
  await t.app.profile.setUsername(owner.id, 'news_ch', ch.id);
  await t.db.all('INSERT INTO sponsored_messages (text, url) VALUES ($1,$2)', ['Ad', 'https://ad.example']);
  // .1 shown in a big public channel and counted
  assert.equal((await t.app.payments.sponsoredFor(reader.id, ch.id))[0].text, 'Ad');
  assert.equal((await t.db.one('SELECT views FROM sponsored_messages'))!.views, 1);
  // .2 Premium hides them; a free user cannot
  await t.app.payments.toggleHideSponsored(p.id, true);
  assert.equal((await t.app.payments.sponsoredFor(p.id, ch.id)).length, 0);
  assert.equal(await code(t.app.payments.toggleHideSponsored(reader.id, true)), 'PREMIUM_ACCOUNT_REQUIRED');
  await t.close();
});
