import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN } from '../src/domain/rules.js';
import { code, setup } from './helpers.js';

test('broadcast channel: only admins with POST may post', async () => {
  const t = await setup();
  const owner = await t.user();
  const sub = await t.user();
  const ch = await t.app.groups.createChannel(owner.id, { title: 'News' });
  const { link } = await t.app.groups.exportInvite(owner.id, ch.id);
  await t.app.groups.join(sub.id, { link });
  assert.equal(await code(t.app.messages.send(sub.id, ch.id, { text: 'hi' })), 'CHAT_ADMIN_REQUIRED');
  assert.equal(await code(t.app.messages.send(owner.id, ch.id, { text: 'post' })), 'OK');
  await t.close();
});

test('supergroup slow mode: allowed values only, second message within the window waits', async () => {
  const t = await setup();
  const owner = await t.user();
  const m = await t.user();
  const g = await t.app.groups.createChannel(owner.id, { title: 'Chat', megagroup: true });
  await t.app.groups.addMember(owner.id, g.id, m.id);
  assert.equal(await code(t.app.groups.setSlowMode(owner.id, g.id, 15)), 'CONSTRAINT_VIOLATION');
  await t.app.groups.setSlowMode(owner.id, g.id, 10);
  await t.app.messages.send(m.id, g.id, { text: 'one' });
  assert.equal(await code(t.app.messages.send(m.id, g.id, { text: 'two' })), 'SLOWMODE_WAIT');
  t.clock.advance(10e3);
  assert.equal(await code(t.app.messages.send(m.id, g.id, { text: 'two' })), 'OK');
  assert.equal(await code(t.app.messages.send(owner.id, g.id, { text: 'admin is exempt' })), 'OK');
  await t.close();
});

test('invite links: join request needs admin approval; usage limit enforced', async () => {
  const t = await setup();
  const owner = await t.user();
  const a = await t.user();
  const b = await t.user();
  const c = await t.user();
  const g = await t.app.groups.createChannel(owner.id, { title: 'Club', megagroup: true });
  const req = await t.app.groups.exportInvite(owner.id, g.id, { requestNeeded: true });
  assert.equal((await t.app.groups.join(a.id, { link: req.link })).requested, true);
  await t.app.groups.decideJoinRequest(owner.id, g.id, a.id, true);
  assert.equal(await code(t.app.messages.send(a.id, g.id, { text: 'in' })), 'OK');
  const one = await t.app.groups.exportInvite(owner.id, g.id, { usageLimit: 1 });
  await t.app.groups.join(b.id, { link: one.link });
  assert.notEqual(await code(t.app.groups.join(c.id, { link: one.link })), 'OK');
  await t.close();
});

test('admin rights: an admin cannot grant rights they do not have; bans block rejoining', async () => {
  const t = await setup();
  const owner = await t.user();
  const adm = await t.user();
  const x = await t.user();
  const g = await t.app.groups.createChannel(owner.id, { title: 'G', megagroup: true });
  await t.app.groups.addMember(owner.id, g.id, adm.id);
  await t.app.groups.addMember(owner.id, g.id, x.id);
  await t.app.groups.editAdmin(owner.id, g.id, adm.id, ADMIN.BAN | ADMIN.ADD_ADMINS);
  assert.equal(await code(t.app.groups.editAdmin(adm.id, g.id, x.id, ADMIN.CHANGE_INFO)), 'RIGHT_FORBIDDEN');
  await t.app.groups.editBanned(adm.id, g.id, x.id, 1);
  const { link } = await t.app.groups.exportInvite(owner.id, g.id);
  assert.equal(await code(t.app.groups.join(x.id, { link })), 'USER_BANNED_IN_CHANNEL');
  await t.close();
});

test('folders: 10 free; pinned chats: 5 free', async () => {
  const t = await setup();
  const a = await t.user();
  const peers: number[] = [];
  for (let i = 0; i < 6; i++) {
    const o = await t.user();
    const m = await t.app.messages.send(o.id, a.id, { text: 'hi' });
    peers.push(m.peer_id);
  }
  for (let id = 2; id < 12; id++) await t.app.folders.saveFilter(a.id, { id, title: `F${id}`, include: [peers[0]] });
  assert.equal(await code(t.app.folders.saveFilter(a.id, { id: 12, title: 'F12', include: [peers[0]] })), 'DIALOG_FILTERS_TOO_MUCH');
  for (let i = 0; i < 5; i++) await t.app.folders.pin(a.id, peers[i], true);
  assert.equal(await code(t.app.folders.pin(a.id, peers[5], true)), 'PINNED_DIALOGS_TOO_MUCH');
  assert.equal((await t.app.folders.dialogsInFilter(a.id, 2)).length, 1);
  await t.close();
});

test('folder flags: non-contacts and groups categories', async () => {
  const t = await setup();
  const a = await t.user();
  const friend = await t.user();
  const stranger = await t.user();
  await t.app.profile.addContact(a.id, friend.id);
  await t.app.messages.send(friend.id, a.id, { text: 'hi' });
  const sm = await t.app.messages.send(stranger.id, a.id, { text: 'hi' });
  const g = await t.app.groups.createChannel(a.id, { title: 'G', megagroup: true });
  await t.app.messages.send(a.id, g.id, { text: 'hello' });
  await t.app.folders.saveFilter(a.id, { id: 2, title: 'Strangers', flags: 2 });
  await t.app.folders.saveFilter(a.id, { id: 3, title: 'Groups', flags: 4 });
  assert.deepEqual((await t.app.folders.dialogsInFilter(a.id, 2)).map((d) => d.peer_id), [sm.peer_id]);
  assert.deepEqual((await t.app.folders.dialogsInFilter(a.id, 3)).map((d) => d.peer_id), [g.id]);
  await t.close();
});
