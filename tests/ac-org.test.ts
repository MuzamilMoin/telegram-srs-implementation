import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FILTER } from '../src/domain/rules.js';
import type { DevPush } from '../src/infra/gateways.js';
import { code, setup } from './helpers.js';

test('AC-ORG-01.1/.2: Chat folders', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  const dm = await t.app.messages.send(a.id, b.id, { text: 'hi' });
  const mg = await t.app.groups.createChannel(a.id, { title: 'Team', megagroup: true });
  // .1 a "Groups" folder shows only groups
  await t.app.folders.saveFilter(a.id, { id: 2, title: 'Groups', flags: FILTER.GROUPS });
  const ids = (await t.app.folders.dialogsInFilter(a.id, 2)).map((d) => Number(d.peer_id));
  assert.ok(ids.includes(mg.id));
  assert.ok(!ids.includes(Number(dm.peer_id)));
  // .2 an empty folder; over 10 folders for a free user
  assert.equal(await code(t.app.folders.saveFilter(a.id, { id: 3, title: 'Empty', include: [] })), 'FILTER_INCLUDE_EMPTY');
  for (let id = 3; id < 12; id++) await t.app.folders.saveFilter(a.id, { id, title: `F${id}`, include: [mg.id] });
  assert.equal(await code(t.app.folders.saveFilter(a.id, { id: 12, title: 'F12', include: [mg.id] })), 'DIALOG_FILTERS_TOO_MUCH');
  await t.close();
});

test('AC-ORG-02.1/.2: Share a folder link', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  const mg = await t.app.groups.createChannel(a.id, { title: 'Team', megagroup: true });
  // .1 export and join: the joiner gets the chats and the folder
  await t.app.folders.saveFilter(a.id, { id: 2, title: 'Work', include: [mg.id] });
  const link = await t.app.folders.exportChatlist(a.id, 2);
  const r = await t.app.folders.joinChatlist(b.id, link.slug);
  assert.deepEqual(r.joined.map(Number), [mg.id]);
  assert.equal(r.filter.title, 'Work');
  // .2 a private chat cannot be shared
  const dm = await t.app.messages.send(a.id, b.id, { text: 'hi' });
  await t.app.folders.saveFilter(a.id, { id: 3, title: 'DM', include: [dm.peer_id] });
  assert.equal(await code(t.app.folders.exportChatlist(a.id, 3)), 'PEERS_INVALID');
  await t.close();
});

test('AC-ORG-03.1/.2: Archive chats', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  const m = await t.app.messages.send(b.id, a.id, { text: 'hi' });
  const folder = async () => (await t.db.one('SELECT folder_id FROM dialogs WHERE user_id=$1 AND peer_id=$2', [a.id, m.peer_id]))!.folder_id;
  // .1 archived; a new message brings an unmuted chat back
  await t.app.folders.archive(a.id, m.peer_id, true);
  assert.equal(await folder(), 1);
  await t.app.messages.send(b.id, a.id, { text: 'again' });
  assert.equal(await folder(), 0);
  // .2 a chat that is not in the list
  assert.equal(await code(t.app.folders.archive(a.id, 999999, true)), 'PEER_ID_INVALID');
  await t.close();
});

test('AC-ORG-04.1/.2: Archive and mute new non-contacts', async () => {
  const t = await setup();
  const me = await t.user();
  const stranger = await t.user();
  const friend = await t.user();
  await t.app.profile.setSettings(me.id, { archiveNonContacts: true });
  await t.app.profile.addContact(me.id, friend.id);
  // .1 a stranger's chat is archived, muted, no push
  const s = await t.app.messages.send(stranger.id, me.id, { text: 'hello' });
  const d = (await t.db.one('SELECT folder_id, muted_until FROM dialogs WHERE user_id=$1 AND peer_id=$2', [me.id, s.peer_id]))!;
  assert.equal(d.folder_id, 1);
  await t.db.idle();
  assert.equal((t.gw.push as DevPush).sent.filter((p) => p.userId === me.id).length, 0);
  // .2 a contact's chat stays in the main list and pushes
  const f = await t.app.messages.send(friend.id, me.id, { text: 'hey' });
  assert.equal((await t.db.one('SELECT folder_id FROM dialogs WHERE user_id=$1 AND peer_id=$2', [me.id, f.peer_id]))!.folder_id, 0);
  await t.db.idle();
  assert.equal((t.gw.push as DevPush).sent.filter((p) => p.userId === me.id).length, 1);
  await t.close();
});

test('AC-ORG-05.1/.2: Global search', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  const c = await t.user();
  const d = await t.user();
  await t.app.messages.send(a.id, b.id, { text: 'pineapple pizza' });
  await t.app.messages.send(c.id, d.id, { text: 'pine cones' });
  // .1 finds messages in the user's chats
  assert.deepEqual((await t.app.messages.searchGlobal(b.id, 'pine')).messages.map((m) => m.text), ['pineapple pizza']);
  // .2 others' chats are not searched; empty query
  assert.ok(!(await t.app.messages.searchGlobal(b.id, 'cones')).messages.length);
  assert.equal(await code(t.app.messages.searchGlobal(b.id, ' ')), 'SEARCH_QUERY_EMPTY');
  await t.close();
});
