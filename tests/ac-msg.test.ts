import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BANNED } from '../src/domain/rules.js';
import type { DevPush } from '../src/infra/gateways.js';
import { code, setup } from './helpers.js';

type T = Awaited<ReturnType<typeof setup>>;
const pushes = async (t: T, uid: number) => {
  await t.db.idle();
  return (t.gw.push as DevPush).sent.filter((p) => p.userId === uid).length;
};

test('AC-MSG-01.1/.2: Send a text message', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  // .1 delivered with a push, in history, randomId is idempotent
  const m = await t.app.messages.send(a.id, b.id, { text: 'hello', randomId: 42 });
  assert.equal(t.app.ctx.bus.sentTo(b.id, 'newMessage').length, 1);
  assert.equal(await pushes(t, b.id), 1);
  assert.deepEqual((await t.app.messages.history(b.id, m.peer_id)).map((r) => r.text), ['hello']);
  assert.equal((await t.app.messages.send(a.id, b.id, { text: 'hello', randomId: 42 })).id, m.id);
  // .2 empty, too long, blocked
  assert.equal(await code(t.app.messages.send(a.id, b.id, { text: '  ' })), 'MESSAGE_EMPTY');
  assert.equal(await code(t.app.messages.send(a.id, b.id, { text: 'x'.repeat(4097) })), 'MESSAGE_TOO_LONG');
  await t.app.profile.block(b.id, a.id);
  assert.equal(await code(t.app.messages.send(a.id, b.id, { text: 'hi' })), 'USER_IS_BLOCKED');
  await t.close();
});

test('AC-MSG-02.1/.2: Saved Messages with tags', async () => {
  const t = await setup();
  const u = await t.user();
  const other = await t.user();
  const m = await t.app.messages.send(u.id, u.id, { text: 'passport scan' });
  // .1 tag and find by tag and by search
  await t.app.messages.tagSaved(u.id, m.id, '📌', 'Docs');
  assert.deepEqual((await t.app.messages.savedByTag(u.id, '📌')).map((r) => r.text), ['passport scan']);
  assert.equal((await t.app.messages.search(u.id, u.id, 'passport')).length, 1);
  // .2 nobody else sees it; title over 12 chars
  assert.equal((await t.app.messages.searchGlobal(other.id, 'passport')).messages.length, 0);
  assert.equal(await code(t.app.messages.tagSaved(u.id, m.id, '📌', 'Thirteen chrs')), 'TITLE_INVALID');
  await t.close();
});

test('AC-MSG-03.1/.2: Schedule a message', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  const at = (s: number) => new Date(+t.clock.now() + s * 1000);
  // .1 published when due
  const m = await t.app.messages.send(a.id, b.id, { text: 'later', scheduleDate: at(3600) });
  assert.equal(t.app.ctx.bus.sentTo(b.id, 'newMessage').length, 0);
  t.clock.advance(3600e3);
  assert.equal(await t.app.messages.publishDue(), 1);
  assert.deepEqual((await t.app.messages.history(b.id, m.peer_id)).map((r) => r.text), ['later']);
  // .2 too soon, too far, too many
  assert.equal(await code(t.app.messages.send(a.id, b.id, { text: 'x', scheduleDate: at(30) })), 'SCHEDULE_DATE_INVALID');
  assert.equal(await code(t.app.messages.send(a.id, b.id, { text: 'x', scheduleDate: at(366 * 86400) })), 'SCHEDULE_DATE_INVALID');
  for (let i = 0; i < 100; i++) await t.app.messages.send(a.id, b.id, { text: `s${i}`, scheduleDate: at(7200) });
  assert.equal(await code(t.app.messages.send(a.id, b.id, { text: 'more', scheduleDate: at(7200) })), 'SCHEDULE_TOO_MUCH');
  await t.close();
});

test('AC-MSG-04.1/.2: Silent messages', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  // .1 silent: delivered, no push
  const m = await t.app.messages.send(a.id, b.id, { text: 'shh', silent: true });
  assert.equal(t.app.ctx.bus.sentTo(b.id, 'newMessage').length, 1);
  assert.equal(await pushes(t, b.id), 0);
  // .2 a normal message pushes; a muted chat does not
  await t.app.messages.send(a.id, b.id, { text: 'loud' });
  assert.equal(await pushes(t, b.id), 1);
  await t.app.folders.mute(b.id, m.peer_id, new Date(+t.clock.now() + 86400e3));
  await t.app.messages.send(a.id, b.id, { text: 'loud again' });
  assert.equal(await pushes(t, b.id), 1);
  await t.close();
});

test('AC-MSG-05.1/.2: Spoiler text and media', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  // .1 the spoiler entity and the media spoiler flag are stored
  const photo = await t.app.media.upload(a.id, Buffer.from('img'), { kind: 'photo', mime: 'image/jpeg', spoiler: true });
  const m = await t.app.messages.send(a.id, b.id, { text: 'secret', entities: [{ type: 'spoiler', offset: 0, length: 6 }], mediaId: photo.id });
  assert.equal((m.entities as any[])[0].type, 'spoiler');
  assert.equal((await t.db.one('SELECT spoiler FROM media WHERE id=$1', [photo.id]))!.spoiler, true);
  // .2 a caption over 1024 characters for a free user
  assert.equal(await code(t.app.messages.send(a.id, b.id, { text: 'c'.repeat(1025), mediaId: photo.id })), 'MEDIA_CAPTION_TOO_LONG');
  await t.close();
});

test('AC-MSG-06.1/.2: Edit a sent message', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  const m = await t.app.messages.send(a.id, b.id, { text: 'helo' });
  // .1 edit within 48 h
  assert.equal((await t.app.messages.edit(a.id, b.id, m.id, 'hello')).text, 'hello');
  assert.equal(t.app.ctx.bus.sentTo(b.id, 'editMessage').length, 1);
  // .2 not the author, unchanged text, after 48 h
  assert.equal(await code(t.app.messages.edit(b.id, a.id, m.id, 'hacked')), 'MESSAGE_AUTHOR_REQUIRED');
  assert.equal(await code(t.app.messages.edit(a.id, b.id, m.id, 'hello')), 'MESSAGE_NOT_MODIFIED');
  t.clock.advance(49 * 3600e3);
  assert.equal(await code(t.app.messages.edit(a.id, b.id, m.id, 'late')), 'MESSAGE_EDIT_TIME_EXPIRED');
  await t.close();
});

test('AC-MSG-07.1/.2: Delete for everyone or for me', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  // .1 revoke removes it for both sides
  const m = await t.app.messages.send(a.id, b.id, { text: 'oops' });
  await t.app.messages.delete(a.id, b.id, [m.id]);
  assert.equal((await t.app.messages.history(b.id, m.peer_id)).length, 0);
  assert.equal((await t.app.messages.history(a.id, m.peer_id)).length, 0);
  // .2 revoke=false hides it only for the caller; a member cannot delete others' messages in a supergroup
  const k = await t.app.messages.send(a.id, b.id, { text: 'keep' });
  await t.app.messages.delete(a.id, b.id, [k.id], false);
  assert.equal((await t.app.messages.history(a.id, k.peer_id)).length, 0);
  assert.equal((await t.app.messages.history(b.id, k.peer_id)).length, 1);
  const mg = await t.app.groups.createChannel(a.id, { title: 'Group', megagroup: true });
  await t.app.groups.addMember(a.id, mg.id, b.id);
  const g = await t.app.messages.send(a.id, mg.id, { text: 'admin post' });
  assert.equal(await code(t.app.messages.delete(b.id, mg.id, [g.id])), 'MESSAGE_DELETE_FORBIDDEN');
  await t.close();
});

test('AC-MSG-08.1/.2: Pin a message', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  const mg = await t.app.groups.createChannel(a.id, { title: 'Group', megagroup: true });
  await t.app.groups.addMember(a.id, mg.id, b.id);
  const m = await t.app.messages.send(a.id, mg.id, { text: 'rules' });
  // .1 pinned for every member
  await t.app.messages.pin(a.id, mg.id, m.id);
  assert.equal(t.app.ctx.bus.sentTo(b.id, 'pinnedMessages').length, 1);
  // .2 members lose the right when the default rights ban PIN
  await t.app.groups.setDefaultRights(a.id, mg.id, BANNED.PIN);
  assert.equal(await code(t.app.messages.pin(b.id, mg.id, m.id, false)), 'CHAT_ADMIN_REQUIRED');
  await t.close();
});

test('AC-MSG-09.1/.2: Forward with or without the author', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  const c = await t.user();
  const m = await t.app.messages.send(a.id, b.id, { text: 'news' });
  // .1 with the author link, and hidden
  const [f1] = await t.app.messages.forward(b.id, m.peer_id, [m.id], c.id);
  assert.equal(Number(f1.fwd_from_peer), a.id);
  const [f2] = await t.app.messages.forward(b.id, m.peer_id, [m.id], c.id, { hideAuthor: true });
  assert.equal(f2.fwd_from_peer, null);
  // .2 a channel with protected content
  const ch = await t.app.groups.createChannel(a.id, { title: 'Closed' });
  await t.app.profile.setUsername(a.id, 'closedchan', ch.id);
  const p = await t.app.messages.send(a.id, ch.id, { text: 'private post' });
  await t.app.groups.setFlag(a.id, ch.id, 'noforwards', true);
  await t.app.groups.join(b.id, { username: 'closedchan' });
  assert.equal(await code(t.app.messages.forward(b.id, ch.id, [p.id], c.id)), 'CHAT_FORWARDS_RESTRICTED');
  await t.close();
});

test('AC-MSG-10.1/.2: Reply with a quote', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  const m = await t.app.messages.send(a.id, b.id, { text: 'hello world' });
  // .1 quote part of the message
  const r = await t.app.messages.send(b.id, a.id, { text: 'yes', replyTo: m.id, quote: 'world' });
  assert.equal(Number(r.reply_to_id), m.id);
  // .2 quote not in the original, reply to a missing message
  assert.equal(await code(t.app.messages.send(b.id, a.id, { text: 'no', replyTo: m.id, quote: 'moon' })), 'QUOTE_TEXT_INVALID');
  assert.equal(await code(t.app.messages.send(b.id, a.id, { text: 'no', replyTo: 9999 })), 'REPLY_MESSAGE_ID_INVALID');
  await t.close();
});

test('AC-MSG-11.1/.2: React to a message', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  const p = await t.user('P', true);
  const m = await t.app.messages.send(a.id, b.id, { text: 'nice' });
  // .1 free keeps 1 reaction, Premium 3
  const r1 = await t.app.messages.react(b.id, a.id, m.id, ['👍', '❤️']);
  assert.equal(r1.reduce((s, r) => s + r.count, 0), 1);
  const mg = await t.app.groups.createChannel(a.id, { title: 'G', megagroup: true });
  await t.app.groups.addMember(a.id, mg.id, p.id);
  const g = await t.app.messages.send(a.id, mg.id, { text: 'post' });
  assert.equal((await t.app.messages.react(p.id, mg.id, g.id, ['👍', '❤️', '🔥'])).length, 3);
  // .2 custom emoji needs Premium; a reaction outside the allowed list
  assert.equal(await code(t.app.messages.react(b.id, a.id, m.id, ['custom:5'])), 'PREMIUM_ACCOUNT_REQUIRED');
  await t.app.groups.setAvailableReactions(a.id, mg.id, ['👍']);
  assert.equal(await code(t.app.messages.react(p.id, mg.id, g.id, ['🔥'])), 'REACTION_INVALID');
  await t.close();
});

test('AC-MSG-12.1/.2: Custom emoji in messages', async () => {
  const t = await setup();
  const p = await t.user('P', true);
  const f = await t.user();
  const ce = [{ type: 'custom_emoji', offset: 0, length: 2, documentId: 7 }];
  // .1 Premium keeps the entity
  const m1 = await t.app.messages.send(p.id, f.id, { text: '😀 hi', entities: ce });
  assert.equal((m1.entities as any[]).length, 1);
  // .2 a free user's entity is stripped, except in Saved Messages
  const m2 = await t.app.messages.send(f.id, p.id, { text: '😀 hi', entities: ce });
  assert.equal((m2.entities as any[]).length, 0);
  const m3 = await t.app.messages.send(f.id, f.id, { text: '😀 hi', entities: ce });
  assert.equal((m3.entities as any[]).length, 1);
  await t.close();
});

test('AC-MSG-13.1/.2: Translate messages', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  const m1 = await t.app.messages.send(a.id, b.id, { text: 'hola' });
  const m2 = await t.app.messages.send(a.id, b.id, { text: 'adios' });
  // .1 one message, original unchanged
  assert.equal(await t.app.messages.translate(b.id, a.id, m1.id, 'en'), '[en] hola');
  assert.equal((await t.app.messages.get(m1.peer_id, m1.id))!.text, 'hola');
  // .2 several messages need Premium
  assert.equal(await code(t.app.messages.translate(b.id, a.id, [m1.id, m2.id], 'en')), 'PREMIUM_ACCOUNT_REQUIRED');
  await t.close();
});

test('AC-MSG-14.1/.2: Read receipts', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  const m = await t.app.messages.send(a.id, b.id, { text: 'did you see' });
  const outbox = async () => (await t.db.one('SELECT read_outbox_max_id FROM dialogs WHERE user_id=$1 AND peer_id=$2', [a.id, m.peer_id]))!.read_outbox_max_id;
  // .2 before reading it stays at 0
  assert.equal(Number(await outbox()), 0);
  // .1 reading sends readOutbox (two ticks)
  await t.app.messages.readHistory(b.id, a.id, m.id);
  assert.equal(t.app.ctx.bus.sentTo(a.id, 'readOutbox').length, 1);
  assert.equal(Number(await outbox()), m.id);
  // .2 no read receipts in a broadcast channel
  const ch = await t.app.groups.createChannel(a.id, { title: 'News' });
  await t.app.profile.setUsername(a.id, 'newsroom', ch.id);
  await t.app.groups.join(b.id, { username: 'newsroom' });
  const p = await t.app.messages.send(a.id, ch.id, { text: 'post' });
  await t.app.messages.readHistory(b.id, ch.id, p.id);
  assert.equal(t.app.ctx.bus.sentTo(a.id, 'readOutbox').length, 1);
  await t.close();
});

test('AC-MSG-15.1/.2: Typing indicator', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  const c = await t.user();
  const m = await t.app.messages.send(a.id, b.id, { text: 'hi' });
  // .1 shown to the other side for 6 s
  const { expiresAt } = await t.app.messages.setTyping(a.id, m.peer_id);
  assert.equal(+expiresAt! - +t.clock.now(), 6000);
  assert.equal(t.app.ctx.bus.sentTo(b.id, 'userTyping').length, 1);
  // .2 none in a broadcast channel; a non-member is refused
  const ch = await t.app.groups.createChannel(a.id, { title: 'News' });
  assert.equal((await t.app.messages.setTyping(a.id, ch.id)).expiresAt, null);
  const mg = await t.app.groups.createChannel(a.id, { title: 'Chat', megagroup: true });
  await t.app.profile.setUsername(a.id, 'openchat9', mg.id);
  assert.equal(await code(t.app.messages.setTyping(c.id, mg.id)), 'CHAT_WRITE_FORBIDDEN');
  await t.close();
});
