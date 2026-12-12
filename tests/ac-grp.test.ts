import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ADMIN, BANNED } from '../src/domain/rules.js';
import { code, setup } from './helpers.js';

type T = Awaited<ReturnType<typeof setup>>;
const supergroup = async (t: T, owner: number, members: number[], o: { forum?: boolean } = {}) => {
  const mg = await t.app.groups.createChannel(owner, { title: 'Group', megagroup: true, ...o });
  for (const m of members) await t.app.groups.addMember(owner, mg.id, m);
  return mg;
};

test('AC-GRP-01.1/.2: Create a basic group', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  const c = await t.user();
  // .2 privacy: c does not allow invites
  await t.app.profile.setPrivacy(c.id, 'chat_invite', 'nobody');
  // .1 the group is created with the allowed contacts
  const { chat, notInvited } = await t.app.groups.createGroup(a.id, 'Friends', [b.id, c.id]);
  assert.ok(chat.id);
  assert.deepEqual(notInvited, [c.id]);
  assert.equal((await t.db.one('SELECT participants_count FROM chats WHERE id=$1', [chat.id]))!.participants_count, 2);
  // .2 more than 200 members
  assert.equal(await code(t.app.groups.createGroup(a.id, 'Huge', Array.from({ length: 200 }, (_, i) => 100000 + i))), 'USERS_TOO_MUCH');
  await t.close();
});

test('AC-GRP-02.1/.2: Upgrade to a supergroup', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  const { chat } = await t.app.groups.createGroup(a.id, 'Club', [b.id]);
  // .2 only the creator can migrate
  assert.equal(await code(t.app.groups.migrate(b.id, chat.id)), 'CHAT_ADMIN_REQUIRED');
  // .1 the creator migrates; members carry over; the old chat is closed
  const mg = await t.app.groups.migrate(a.id, chat.id);
  assert.equal(mg.megagroup, true);
  assert.ok(await t.db.one('SELECT 1 FROM participants WHERE peer_id=$1 AND user_id=$2', [mg.id, b.id]));
  assert.equal(await code(t.app.messages.send(b.id, chat.id, { text: 'hi' })), 'CHAT_MIGRATED');
  await t.close();
});

test('AC-GRP-03.1/.2: Forum topics', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  // .1 topics; a closed topic blocks members but not admins
  const mg = await supergroup(t, a.id, [b.id], { forum: true });
  const topic = await t.app.groups.createTopic(a.id, mg.id, 'Help');
  assert.equal(await code(t.app.messages.send(b.id, mg.id, { text: 'q', topicId: topic.id })), 'OK');
  await t.app.groups.setTopicClosed(a.id, mg.id, topic.id, true);
  assert.equal(await code(t.app.messages.send(b.id, mg.id, { text: 'q2', topicId: topic.id })), 'TOPIC_CLOSED');
  assert.equal(await code(t.app.messages.send(a.id, mg.id, { text: 'a', topicId: topic.id })), 'OK');
  // .2 no forum mode; forum on a broadcast channel is rejected by the schema
  const plain = await supergroup(t, a.id, []);
  assert.equal(await code(t.app.groups.createTopic(a.id, plain.id, 'X')), 'CHANNEL_FORUM_MISSING');
  const ch = await t.app.groups.createChannel(a.id, { title: 'News' });
  assert.notEqual(await code(t.app.groups.toggleForum(a.id, ch.id, true)), 'OK');
  await t.close();
});

test('AC-GRP-04.1/.2: Promote an admin', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  const c = await t.user();
  const mg = await supergroup(t, a.id, [b.id, c.id]);
  // .1 grant PIN and DELETE
  await t.app.groups.editAdmin(a.id, mg.id, b.id, ADMIN.PIN | ADMIN.DELETE | ADMIN.ADD_ADMINS, 'Mod');
  assert.equal((await t.db.one('SELECT admin_rights FROM participants WHERE peer_id=$1 AND user_id=$2', [mg.id, b.id]))!.admin_rights, ADMIN.PIN | ADMIN.DELETE | ADMIN.ADD_ADMINS);
  // .2 cannot grant rights one lacks; cannot change the creator
  assert.equal(await code(t.app.groups.editAdmin(b.id, mg.id, c.id, ADMIN.BAN)), 'RIGHT_FORBIDDEN');
  assert.equal(await code(t.app.groups.editAdmin(b.id, mg.id, a.id, ADMIN.PIN)), 'USER_CREATOR');
  await t.close();
});

test('AC-GRP-05.1/.2: Restrict a member', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  const c = await t.user();
  const d = await t.user();
  const mg = await supergroup(t, a.id, [b.id, c.id, d.id]);
  // .1 restricted from sending for 2 days, lifted after
  await t.app.groups.editBanned(a.id, mg.id, b.id, BANNED.SEND, new Date(+t.clock.now() + 2 * 86400e3));
  assert.equal(await code(t.app.messages.send(b.id, mg.id, { text: 'hi' })), 'CHAT_WRITE_FORBIDDEN');
  t.clock.advance(2 * 86400e3 + 1000);
  assert.equal(await code(t.app.messages.send(b.id, mg.id, { text: 'hi' })), 'OK');
  // .2 the creator, or an admin promoted by someone else
  await t.app.groups.editAdmin(a.id, mg.id, c.id, ADMIN.BAN);
  await t.app.groups.editAdmin(a.id, mg.id, d.id, ADMIN.PIN);
  assert.equal(await code(t.app.groups.editBanned(c.id, mg.id, a.id, BANNED.SEND)), 'USER_ADMIN_INVALID');
  assert.equal(await code(t.app.groups.editBanned(c.id, mg.id, d.id, BANNED.SEND)), 'USER_ADMIN_INVALID');
  await t.close();
});

test('AC-GRP-06.1/.2: Slow mode', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  const mg = await supergroup(t, a.id, [b.id]);
  // .1 one message per 30 s
  await t.app.groups.setSlowMode(a.id, mg.id, 30);
  await t.app.messages.send(b.id, mg.id, { text: '1' });
  assert.equal(await code(t.app.messages.send(b.id, mg.id, { text: '2' })), 'SLOWMODE_WAIT');
  t.clock.advance(30e3);
  assert.equal(await code(t.app.messages.send(b.id, mg.id, { text: '3' })), 'OK');
  // .2 admins are exempt; basic groups have no slow mode
  await t.app.messages.send(a.id, mg.id, { text: 'x' });
  assert.equal(await code(t.app.messages.send(a.id, mg.id, { text: 'y' })), 'OK');
  const { chat } = await t.app.groups.createGroup(a.id, 'Basic', [b.id]);
  assert.equal(await code(t.app.groups.setSlowMode(a.id, chat.id, 30)), 'CHANNEL_INVALID');
  await t.close();
});

test('AC-GRP-07.1/.2: Anti-spam', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  const mg = await supergroup(t, a.id, [b.id]);
  // .2 under 200 members
  assert.equal(await code(t.app.groups.setFlag(a.id, mg.id, 'antispam', true)), 'PARTICIPANTS_TOO_FEW');
  // .1 a new member's spam is removed before delivery and logged
  await t.db.all('UPDATE channels SET participants_count=200 WHERE id=$1', [mg.id]);
  await t.app.groups.setFlag(a.id, mg.id, 'antispam', true);
  const m = await t.app.messages.send(b.id, mg.id, { text: 'free money at https://scam.example' });
  assert.equal(m.deleted, true);
  assert.ok(await t.db.one(`SELECT 1 FROM admin_log WHERE peer_id=$1 AND action='antispam'`, [mg.id]));
  await t.close();
});

test('AC-GRP-08.1/.2: Anonymous admin', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  const c = await t.user();
  const mg = await supergroup(t, a.id, [b.id, c.id]);
  // .1 an admin with ANONYMOUS posts as the group, signed with the rank
  await t.app.groups.editAdmin(a.id, mg.id, b.id, ADMIN.ANONYMOUS, 'Mod');
  const m = await t.app.messages.send(b.id, mg.id, { text: 'notice' });
  assert.equal(m.post_author, 'Mod');
  const seen = (await t.app.messages.history(c.id, mg.id)).find((r) => r.id === m.id)!;
  assert.equal(Number(seen.from_id), mg.id);
  // .2 without the right the real sender is shown
  const n = await t.app.messages.send(c.id, mg.id, { text: 'me' });
  assert.equal(Number((await t.app.messages.history(b.id, mg.id)).find((r) => r.id === n.id)!.from_id), c.id);
  await t.close();
});

test('AC-GRP-09.1/.2: Invite links', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  const c = await t.user();
  const mg = await supergroup(t, a.id, []);
  // .1 a single-use link lets one user in
  const one = await t.app.groups.exportInvite(a.id, mg.id, { usageLimit: 1 });
  assert.equal((await t.app.groups.join(b.id, { link: one.link })).joined, true);
  // .2 used up, expired, revoked
  assert.equal(await code(t.app.groups.join(c.id, { link: one.link })), 'INVITE_HASH_EXPIRED');
  const exp = await t.app.groups.exportInvite(a.id, mg.id, { expireAt: new Date(+t.clock.now() + 3600e3) });
  t.clock.advance(3601e3);
  assert.equal(await code(t.app.groups.join(c.id, { link: exp.link })), 'INVITE_HASH_EXPIRED');
  const rev = await t.app.groups.exportInvite(a.id, mg.id);
  await t.app.groups.revokeInvite(a.id, mg.id, rev.link);
  assert.equal(await code(t.app.groups.join(c.id, { link: rev.link })), 'INVITE_HASH_EXPIRED');
  await t.close();
});

test('AC-GRP-10.1/.2: Join requests', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  const c = await t.user();
  const mg = await supergroup(t, a.id, []);
  const l = await t.app.groups.exportInvite(a.id, mg.id, { requestNeeded: true });
  // .1 request, approve, member
  assert.equal((await t.app.groups.join(b.id, { link: l.link })).requested, true);
  assert.equal(t.app.ctx.bus.sentTo(a.id, 'pendingJoinRequest').length, 1);
  await t.app.groups.decideJoinRequest(a.id, mg.id, b.id, true);
  assert.equal(await code(t.app.messages.send(b.id, mg.id, { text: 'hi' })), 'OK');
  // .2 declined: not a member
  await t.app.groups.join(c.id, { link: l.link });
  await t.app.groups.decideJoinRequest(a.id, mg.id, c.id, false);
  assert.equal(await code(t.app.messages.send(c.id, mg.id, { text: 'hi' })), 'CHAT_WRITE_FORBIDDEN');
  await t.close();
});

test('AC-GRP-11.1/.2: Polls and quizzes', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  const mg = await supergroup(t, a.id, [b.id]);
  // .1 quiz with one correct answer; a vote is counted
  const poll = await t.app.media.createPoll(a.id, { question: 'Capital of France?', options: ['Paris', 'Rome'], quiz: true, correct: 0 });
  const m = await t.app.messages.send(a.id, mg.id, { mediaId: poll.id });
  const r = await t.app.media.vote(b.id, mg.id, m.id, [0]);
  assert.equal(r.total, 1);
  assert.equal(r.answers[0].correct, true);
  // .2 too few options, quiz without a valid answer, second quiz vote
  assert.equal(await code(t.app.media.createPoll(a.id, { question: 'Q', options: ['only'] })), 'POLL_OPTION_INVALID');
  assert.equal(await code(t.app.media.createPoll(a.id, { question: 'Q', options: ['x', 'y'], quiz: true })), 'QUIZ_CORRECT_ANSWERS_INVALID');
  assert.equal(await code(t.app.media.vote(b.id, mg.id, m.id, [1])), 'ALREADY_VOTED');
  await t.close();
});

test('AC-GRP-12.1/.2: Boost a group', async () => {
  const t = await setup();
  const a = await t.user();
  const p = await t.user('P', true);
  const f = await t.user();
  const mg = await supergroup(t, a.id, [p.id, f.id]);
  // .1 a Premium member boosts it to level 1
  assert.equal((await t.app.stories.boost(p.id, mg.id)).level, 1);
  // .2 free users cannot boost
  assert.equal(await code(t.app.stories.boost(f.id, mg.id)), 'PREMIUM_ACCOUNT_REQUIRED');
  await t.close();
});
