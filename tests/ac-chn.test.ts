import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ADMIN } from '../src/domain/rules.js';
import { code, setup } from './helpers.js';

type T = Awaited<ReturnType<typeof setup>>;
let n = 0;
const channel = async (t: T, owner: number, subs: number[]) => {
  const ch = await t.app.groups.createChannel(owner, { title: 'News' });
  const name = `newschan${++n}`;
  await t.app.profile.setUsername(owner, name, ch.id);
  for (const s of subs) await t.app.groups.join(s, { username: name });
  return ch;
};
const stars = (t: T, uid: number, amount: number) => t.app.payments.buyStars(uid, 'apple', `stars:${amount}:r${uid}x${++n}`);

test('AC-CHN-01.1/.2: Create a channel and get subscribers', async () => {
  const t = await setup();
  const a = await t.user();
  const s = await t.user();
  // .1 subscribers join by username
  const ch = await channel(t, a.id, [s.id]);
  assert.ok(await t.db.one('SELECT 1 FROM participants WHERE peer_id=$1 AND user_id=$2', [ch.id, s.id]));
  // .2 subscribers cannot post
  assert.equal(await code(t.app.messages.send(s.id, ch.id, { text: 'hi' })), 'CHAT_ADMIN_REQUIRED');
  await t.close();
});

test('AC-CHN-02.1/.2: Post to a channel', async () => {
  const t = await setup();
  const a = await t.user();
  const s = await t.user();
  const e = await t.user();
  const ch = await channel(t, a.id, [s.id, e.id]);
  // .1 reaches subscribers; views are counted
  const p = await t.app.messages.send(a.id, ch.id, { text: 'post' });
  assert.equal(t.app.ctx.bus.sentTo(s.id, 'newMessage').length, 1);
  await t.app.messages.history(s.id, ch.id);
  assert.equal((await t.db.one('SELECT views FROM messages WHERE peer_id=$1 AND id=$2', [ch.id, p.id]))!.views, 1);
  // .2 an admin without the POST right
  await t.app.groups.editAdmin(a.id, ch.id, e.id, ADMIN.EDIT);
  assert.equal(await code(t.app.messages.send(e.id, ch.id, { text: 'x' })), 'CHAT_ADMIN_REQUIRED');
  await t.close();
});

test('AC-CHN-03.1/.2: Link a discussion group', async () => {
  const t = await setup();
  const a = await t.user();
  const ch = await channel(t, a.id, []);
  const mg = await t.app.groups.createChannel(a.id, { title: 'Comments', megagroup: true });
  // .1 posts are copied into the linked group
  await t.app.groups.linkDiscussion(a.id, ch.id, mg.id);
  const p = await t.app.messages.send(a.id, ch.id, { text: 'discuss this' });
  const copy = (await t.app.messages.history(a.id, mg.id)).find((m) => m.text === 'discuss this')!;
  assert.equal(Number(copy.fwd_from_peer), ch.id);
  assert.equal(Number(copy.fwd_from_msg), p.id);
  // .2 the group must be a supergroup
  const other = await channel(t, a.id, []);
  assert.equal(await code(t.app.groups.linkDiscussion(a.id, ch.id, other.id)), 'MEGAGROUP_REQUIRED');
  await t.close();
});

test('AC-CHN-04.1/.2: Comment on a channel post', async () => {
  const t = await setup();
  const a = await t.user();
  const m = await t.user();
  const x = await t.user();
  const ch = await channel(t, a.id, [m.id, x.id]);
  const mg = await t.app.groups.createChannel(a.id, { title: 'Comments', megagroup: true });
  await t.app.groups.addMember(a.id, mg.id, m.id);
  await t.app.groups.linkDiscussion(a.id, ch.id, mg.id);
  await t.app.messages.send(a.id, ch.id, { text: 'post' });
  const root = (await t.app.messages.history(a.id, mg.id)).find((r) => r.text === 'post')!;
  // .1 a group member comments
  const c = await t.app.messages.send(m.id, mg.id, { text: 'great', replyTo: root.id });
  assert.equal(Number(c.reply_to_id), root.id);
  // .2 a non-member cannot
  assert.equal(await code(t.app.messages.send(x.id, mg.id, { text: 'me too', replyTo: root.id })), 'CHAT_WRITE_FORBIDDEN');
  await t.close();
});

test('AC-CHN-05.1/.2: Channel statistics', async () => {
  const t = await setup();
  const a = await t.user();
  const s = await t.user();
  const ch = await channel(t, a.id, [s.id]);
  // .2 under 500 subscribers; not an admin
  assert.equal(await code(t.app.groups.getStats(a.id, ch.id)), 'STATS_UNAVAILABLE');
  await t.db.all('UPDATE channels SET participants_count=500 WHERE id=$1', [ch.id]);
  assert.equal(await code(t.app.groups.getStats(s.id, ch.id)), 'CHAT_ADMIN_REQUIRED');
  // .1 admin at 500
  assert.equal((await t.app.groups.getStats(a.id, ch.id)).followers, 500);
  await t.close();
});

test('AC-CHN-06.1/.2: Post signatures', async () => {
  const t = await setup();
  const a = await t.user('Alice');
  const s = await t.user();
  const ch = await channel(t, a.id, [s.id]);
  // .2 off by default: no author
  assert.equal((await t.app.messages.send(a.id, ch.id, { text: 'p1' })).post_author, null);
  // .1 on: the admin's name
  await t.app.groups.setFlag(a.id, ch.id, 'signatures', true);
  assert.equal((await t.app.messages.send(a.id, ch.id, { text: 'p2' })).post_author, 'Alice');
  // .2 a subscriber cannot change it
  assert.equal(await code(t.app.groups.setFlag(s.id, ch.id, 'signatures', false)), 'CHAT_ADMIN_REQUIRED');
  await t.close();
});

test('AC-CHN-07.1/.2: Channel stories', async () => {
  const t = await setup();
  const a = await t.user();
  const p = await t.user('P', true);
  const ch = await channel(t, a.id, [p.id]);
  const photo = await t.app.media.upload(a.id, Buffer.from('img'), { kind: 'photo', mime: 'image/jpeg' });
  // .2 level 0
  assert.equal(await code(t.app.stories.post(a.id, { mediaId: photo.id, channelId: ch.id })), 'BOOSTS_REQUIRED');
  // .1 level 1 and POST_STORIES
  await t.app.stories.boost(p.id, ch.id);
  const st = await t.app.stories.post(a.id, { mediaId: photo.id, channelId: ch.id });
  assert.equal(Number(st.peer_id), ch.id);
  await t.close();
});

test('AC-CHN-08.1/.2: Giveaway', async () => {
  const t = await setup();
  const a = await t.user();
  const s = await t.user();
  const ch = await channel(t, a.id, [s.id]);
  const until = new Date(+t.clock.now() + 86400e3);
  // .2 not enough Stars; date in the past
  assert.equal(await code(t.app.stories.createGiveaway(a.id, ch.id, { prize: 'stars', stars: 50, quantity: 1, untilDate: until })), 'BALANCE_TOO_LOW');
  await stars(t, a.id, 100);
  assert.equal(await code(t.app.stories.createGiveaway(a.id, ch.id, { prize: 'stars', stars: 50, quantity: 1, untilDate: new Date(+t.clock.now() - 1000) })), 'GIVEAWAY_DATE_INVALID');
  // .1 drawn after the date; the winner gets the Stars
  await t.app.stories.createGiveaway(a.id, ch.id, { prize: 'stars', stars: 50, quantity: 1, untilDate: until });
  t.clock.advance(86400e3);
  const [g] = await t.app.stories.drawDue();
  assert.deepEqual(g.winners.map(Number), [s.id]);
  assert.equal(await t.app.payments.balance(s.id), 50);
  assert.equal(t.app.ctx.bus.sentTo(s.id, 'giveawayWon').length, 1);
  await t.close();
});

test('AC-CHN-09.1/.2: Boost a channel', async () => {
  const t = await setup();
  const a = await t.user();
  const p = await t.user('P', true);
  const f = await t.user();
  const ch = await channel(t, a.id, [p.id, f.id]);
  // .1 a Premium boost lasts one year
  assert.equal((await t.app.stories.boost(p.id, ch.id)).boosts, 1);
  t.clock.advance(366 * 86400e3);
  assert.equal((await t.app.stories.recountBoosts(ch.id)).boosts, 0);
  // .2 free users; a 5th boost
  assert.equal(await code(t.app.stories.boost(f.id, ch.id)), 'PREMIUM_ACCOUNT_REQUIRED');
  await t.db.all(`UPDATE users SET premium_until=$2 WHERE id=$1`, [p.id, new Date(+t.clock.now() + 365 * 86400e3)]);
  for (let i = 0; i < 4; i++) await t.app.stories.boost(p.id, ch.id);
  assert.equal(await code(t.app.stories.boost(p.id, ch.id)), 'BOOST_NOT_MODIFIED');
  await t.close();
});

test('AC-CHN-10.1/.2: Paid reactions with Stars', async () => {
  const t = await setup();
  const a = await t.user();
  const s = await t.user();
  const ch = await channel(t, a.id, [s.id]);
  const p = await t.app.messages.send(a.id, ch.id, { text: 'post' });
  // .2 no Stars; over 2500
  assert.equal(await code(t.app.payments.sendPaidReaction(s.id, ch.id, p.id, 10)), 'BALANCE_TOO_LOW');
  assert.equal(await code(t.app.payments.sendPaidReaction(s.id, ch.id, p.id, 2501)), 'STARS_AMOUNT_INVALID');
  // .1 10 Stars move from the reader to the creator
  await stars(t, s.id, 100);
  await t.app.payments.sendPaidReaction(s.id, ch.id, p.id, 10);
  assert.equal(await t.app.payments.balance(s.id), 90);
  assert.equal(await t.app.payments.balance(a.id), 10);
  await t.close();
});

test('AC-CHN-11.1/.2: Paid media', async () => {
  const t = await setup();
  const a = await t.user();
  const s = await t.user();
  const photo = await t.app.media.upload(a.id, Buffer.from('premium-photo'), { kind: 'photo', mime: 'image/jpeg' });
  const paid = await t.app.media.createPaidMedia(a.id, [photo.id], 20);
  // .2 not bought yet
  assert.equal(await code(t.app.media.download(s.id, photo.id)), 'PAYMENT_REQUIRED');
  // .1 buy, then download
  await stars(t, s.id, 50);
  await t.app.payments.purchasePaidMedia(s.id, paid.id);
  assert.equal((await t.app.media.download(s.id, photo.id)).toString(), 'premium-photo');
  // .2 already bought
  assert.equal(await code(t.app.payments.purchasePaidMedia(s.id, paid.id)), 'MEDIA_ALREADY_PURCHASED');
  await t.close();
});
