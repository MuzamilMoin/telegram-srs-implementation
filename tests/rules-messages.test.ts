import assert from 'node:assert/strict';
import { test } from 'node:test';
import { code, setup } from './helpers.js';

test('BR typing indicator: shown to the other members for 6 seconds; not in broadcast channels; non-members rejected', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  const c = await t.user();
  const m = await t.app.messages.send(a.id, b.id, { text: 'hi' });
  const { expiresAt } = await t.app.messages.setTyping(a.id, m.peer_id);
  assert.equal(+expiresAt! - +t.clock.now(), 6000);
  assert.equal(t.app.ctx.bus.sentTo(b.id, 'userTyping').length, 1);
  const ch = await t.app.groups.createChannel(a.id, { title: 'News' });
  assert.equal((await t.app.messages.setTyping(a.id, ch.id)).expiresAt, null);
  const mg = await t.app.groups.createChannel(a.id, { title: 'Chat', megagroup: true });
  await t.app.profile.setUsername(a.id, 'openchat123', mg.id);
  assert.equal(await code(t.app.messages.setTyping(c.id, mg.id)), 'CHAT_WRITE_FORBIDDEN');
  await t.close();
});

test('BR saved message tags: a tag on a Saved Messages entry filters them; tag title at most 12 characters', async () => {
  const t = await setup();
  const u = await t.user();
  const m1 = await t.app.messages.send(u.id, u.id, { text: 'invoice.pdf' });
  await t.app.messages.send(u.id, u.id, { text: 'recipe' });
  assert.equal(await code(t.app.messages.tagSaved(u.id, m1.id, '💼', 'Thirteen chrs')), 'TITLE_INVALID');
  await t.app.messages.tagSaved(u.id, m1.id, '💼', 'Work');
  assert.deepEqual((await t.app.messages.savedByTag(u.id, '💼')).map((m) => m.text), ['invoice.pdf']);
  assert.equal(await code(t.app.messages.tagSaved(u.id, 999, '💼')), 'MESSAGE_ID_INVALID');
  await t.close();
});

test('BR global search: finds messages in the user\'s chats, public chats and contacts; empty query rejected', async () => {
  const t = await setup();
  const a = await t.user('Pinecone');
  const b = await t.user();
  const stranger = await t.user();
  await t.app.messages.send(a.id, b.id, { text: 'I like pineapple' });
  await t.app.messages.send(stranger.id, a.id, { text: 'pine forest' });
  const ch = await t.app.groups.createChannel(stranger.id, { title: 'Pine news' });
  await t.app.profile.setUsername(stranger.id, 'pinenews', ch.id);
  await t.app.profile.addContact(b.id, a.id);
  assert.equal(await code(t.app.messages.searchGlobal(b.id, '  ')), 'SEARCH_QUERY_EMPTY');
  const r = await t.app.messages.searchGlobal(b.id, 'pine');
  assert.deepEqual(r.messages.map((m) => m.text), ['I like pineapple']);
  assert.deepEqual(r.publicChats.map((c) => c.username), ['pinenews']);
  assert.deepEqual(r.contacts.map((c) => c.id), [a.id]);
  await t.close();
});

test('BR anti-spam: a spam message from a member who joined less than 24 h ago is held; an admin "not spam" report delivers it', async () => {
  const t = await setup();
  const owner = await t.user();
  const newbie = await t.user();
  const mg = await t.app.groups.createChannel(owner.id, { title: 'Big group', megagroup: true });
  await t.app.groups.addMember(owner.id, mg.id, newbie.id);
  assert.equal(await code(t.app.groups.setFlag(owner.id, mg.id, 'antispam', true)), 'PARTICIPANTS_TOO_FEW');
  await t.db.all('UPDATE channels SET participants_count=200 WHERE id=$1', [mg.id]);
  await t.app.groups.setFlag(owner.id, mg.id, 'antispam', true);
  const spam = await t.app.messages.send(newbie.id, mg.id, { text: 'free money at https://scam.example' });
  assert.equal(spam.deleted, true);
  assert.equal((await t.app.messages.history(owner.id, mg.id)).some((m) => m.id === spam.id), false);
  assert.equal(t.app.ctx.bus.sentTo(owner.id, 'newMessage').some((u: any) => u.message.id === spam.id), false);
  assert.equal(await code(t.app.messages.reportNotSpam(newbie.id, mg.id, spam.id)), 'CHAT_ADMIN_REQUIRED');
  await t.app.messages.reportNotSpam(owner.id, mg.id, spam.id);
  assert.equal((await t.app.messages.history(owner.id, mg.id)).some((m) => m.id === spam.id), true);
  const clean = await t.app.messages.send(newbie.id, mg.id, { text: 'hello everyone' });
  assert.notEqual(clean.deleted, true);
  t.clock.advance(86401e3);
  assert.notEqual((await t.app.messages.send(newbie.id, mg.id, { text: 'crypto airdrop https://x.example' })).deleted, true);
  await t.close();
});

test('BR anti-spam can be turned on only in supergroups with at least 200 members', async () => {
  const t = await setup();
  const owner = await t.user();
  const ch = await t.app.groups.createChannel(owner.id, { title: 'News' });
  await t.db.all('UPDATE channels SET participants_count=500 WHERE id=$1', [ch.id]);
  assert.equal(await code(t.app.groups.setFlag(owner.id, ch.id, 'antispam', true)), 'CHANNEL_INVALID');
  await t.close();
});

test('BR scheduled messages: 60 s to 365 days ahead; at most 100 per chat', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  const at = (s: number) => new Date(+t.clock.now() + s * 1000);
  assert.equal(await code(t.app.messages.send(a.id, b.id, { text: 'x', scheduleDate: at(30) })), 'SCHEDULE_DATE_INVALID');
  assert.equal(await code(t.app.messages.send(a.id, b.id, { text: 'x', scheduleDate: at(366 * 86400) })), 'SCHEDULE_DATE_INVALID');
  for (let i = 0; i < 100; i++) await t.app.messages.send(a.id, b.id, { text: `s${i}`, scheduleDate: at(3600) });
  assert.equal(await code(t.app.messages.send(a.id, b.id, { text: 'one more', scheduleDate: at(3600) })), 'SCHEDULE_TOO_MUCH');
  await t.close();
});

test('BR quote reply: the quoted text must be part of the original message', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  const m = await t.app.messages.send(a.id, b.id, { text: 'meet at the station at noon' });
  assert.equal(await code(t.app.messages.send(b.id, a.id, { text: 'ok', replyTo: m.id, quote: 'at the airport' })), 'QUOTE_TEXT_INVALID');
  assert.equal((await t.app.messages.send(b.id, a.id, { text: 'ok', replyTo: m.id, quote: 'at noon' })).quote_text, 'at noon');
  await t.close();
});

test('BR custom emoji: free users cannot send custom emoji except in Saved Messages', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  const p = await t.user('P', true);
  const ents = [{ type: 'custom_emoji', offset: 0, length: 2, documentId: 1 }, { type: 'bold', offset: 3, length: 2 }];
  assert.deepEqual((await t.app.messages.send(a.id, b.id, { text: '😀 hi', entities: ents })).entities.map((e: any) => e.type), ['bold']);
  assert.equal((await t.app.messages.send(a.id, a.id, { text: '😀 hi', entities: ents })).entities.length, 2);
  assert.equal((await t.app.messages.send(p.id, b.id, { text: '😀 hi', entities: ents })).entities.length, 2);
  await t.close();
});

test('BR translate: one message for everyone; several at once need Premium', async () => {
  const t = await setup();
  const a = await t.user();
  const p = await t.user('P', true);
  const m1 = await t.app.messages.send(a.id, p.id, { text: 'hola' });
  const m2 = await t.app.messages.send(a.id, p.id, { text: 'adios' });
  assert.equal(typeof (await t.app.messages.translate(a.id, m1.peer_id, m1.id, 'en')), 'string');
  assert.equal(await code(t.app.messages.translate(a.id, m1.peer_id, [m1.id, m2.id], 'en')), 'PREMIUM_ACCOUNT_REQUIRED');
  assert.equal(((await t.app.messages.translate(p.id, m1.peer_id, [m1.id, m2.id], 'en')) as string[]).length, 2);
  await t.close();
});

test('BR non-contacts: a new chat from a non-contact is archived and muted; an unmuted archived chat returns on a new message', async () => {
  const t = await setup();
  const me = await t.user();
  const stranger = await t.user();
  await t.app.profile.setSettings(me.id, { archiveNonContacts: true });
  const m = await t.app.messages.send(stranger.id, me.id, { text: 'hello' });
  const d = (await t.db.one('SELECT folder_id, muted_until FROM dialogs WHERE user_id=$1 AND peer_id=$2', [me.id, m.peer_id]))!;
  assert.equal(d.folder_id, 1);
  assert.equal(new Date(d.muted_until).getUTCFullYear(), 9999);
  assert.equal(t.app.ctx.bus.sentTo(me.id, 'newMessage').length, 1);
  await t.app.folders.mute(me.id, m.peer_id, null);
  await t.app.messages.send(stranger.id, me.id, { text: 'again' });
  assert.equal((await t.db.one('SELECT folder_id FROM dialogs WHERE user_id=$1 AND peer_id=$2', [me.id, m.peer_id]))!.folder_id, 0);
  await t.close();
});

test('BR discussion group: must be a supergroup; every channel post is copied into it as the comment thread root', async () => {
  const t = await setup();
  const owner = await t.user();
  const news = await t.app.groups.createChannel(owner.id, { title: 'News' });
  const other = await t.app.groups.createChannel(owner.id, { title: 'Other' });
  const chat = await t.app.groups.createChannel(owner.id, { title: 'Comments', megagroup: true });
  assert.equal(await code(t.app.groups.linkDiscussion(owner.id, news.id, other.id)), 'MEGAGROUP_REQUIRED');
  await t.app.groups.linkDiscussion(owner.id, news.id, chat.id);
  const post = await t.app.messages.send(owner.id, news.id, { text: 'Big announcement' });
  const copy = (await t.app.messages.history(owner.id, chat.id)).find((m) => m.text === 'Big announcement')!;
  assert.equal(copy.fwd_from_peer, news.id);
  assert.equal(copy.fwd_from_msg, post.id);
  await t.close();
});
