import assert from 'node:assert/strict';
import { createHash, getDiffieHellman } from 'node:crypto';
import { test } from 'node:test';
import { stickerFileOk } from '../src/services/media.js';
import { code, setup } from './helpers.js';

test('BR channel statistics: admins only, and only with at least 500 members', async () => {
  const t = await setup();
  const owner = await t.user();
  const member = await t.user();
  const mg = await t.app.groups.createChannel(owner.id, { title: 'Big', megagroup: true });
  await t.app.groups.addMember(owner.id, mg.id, member.id);
  assert.equal(await code(t.app.groups.getStats(member.id, mg.id)), 'CHAT_ADMIN_REQUIRED');
  assert.equal(await code(t.app.groups.getStats(owner.id, mg.id)), 'STATS_UNAVAILABLE');
  await t.db.all('UPDATE channels SET participants_count=500 WHERE id=$1', [mg.id]);
  assert.equal((await t.app.groups.getStats(owner.id, mg.id)).followers, 500);
  await t.close();
});

test('BR chat folders: 10 free / 30 Premium; at most 100 / 200 chats per folder', async () => {
  const t = await setup();
  const p = await t.user('P', true);
  const a = await t.user();
  const dm = (await t.app.messages.send(p.id, a.id, { text: 'hi' })).peer_id;
  for (let id = 2; id < 32; id++) await t.app.folders.saveFilter(p.id, { id, title: `F${id}`, include: [dm] });
  assert.equal(await code(t.app.folders.saveFilter(p.id, { id: 32, title: 'F32', include: [dm] })), 'DIALOG_FILTERS_TOO_MUCH');
  const peers = Array.from({ length: 101 }, (_, i) => i + 1);
  assert.equal(await code(t.app.folders.saveFilter(a.id, { id: 2, title: 'Big', include: peers })), 'CHATLIST_INCLUDE_INVALID');
  assert.equal(await code(t.app.folders.saveFilter(a.id, { id: 2, title: 'Empty', include: [] })), 'FILTER_INCLUDE_EMPTY');
  await t.app.folders.saveFilter(a.id, { id: 2, title: 'Small', include: [dm] });
  assert.equal(t.app.ctx.bus.sentTo(a.id, 'dialogFilter').length, 1);
  await t.close();
});

test('BR shared folder link: every chat in it must be a group or channel where the sharer can invite', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  const { chat } = await t.app.groups.createGroup(b.id, 'Theirs', [a.id]);
  const dm = await t.app.messages.send(b.id, a.id, { text: 'hi' });
  await t.app.folders.saveFilter(a.id, { id: 2, title: 'Mixed', include: [chat.id] });
  assert.equal(await code(t.app.folders.exportChatlist(a.id, 2)), 'PEERS_INVALID');
  await t.app.folders.saveFilter(a.id, { id: 3, title: 'DM', include: [dm.peer_id] });
  assert.equal(await code(t.app.folders.exportChatlist(a.id, 3)), 'PEERS_INVALID');
  const own = await t.app.groups.createChannel(a.id, { title: 'Own', megagroup: true });
  await t.app.folders.saveFilter(a.id, { id: 4, title: 'Own', include: [own.id] });
  assert.ok((await t.app.folders.exportChatlist(a.id, 4)).slug);
  await t.close();
});

const startCall = async (t: Awaited<ReturnType<typeof setup>>) => {
  const a = await t.user();
  const b = await t.user();
  const gA = 'aa11';
  const c = await t.app.calls.request(a.id, b.id, createHash('sha256').update(gA).digest('hex'));
  return { a, b, c, gA };
};

test('BR call ringing: an unanswered call becomes missed after 45 seconds', async () => {
  const t = await setup();
  const { c } = await startCall(t);
  t.clock.advance(44e3);
  assert.equal(await t.app.calls.expireRinging(), 0);
  t.clock.advance(2e3);
  assert.equal(await t.app.calls.expireRinging(), 1);
  assert.equal((await t.db.one('SELECT reason FROM phone_calls WHERE id=$1', [c.id]))!.reason, 'missed');
  await t.close();
});

test('BR call heartbeat: an active call with no heartbeat for 30 seconds is discarded as disconnected', async () => {
  const t = await setup();
  const { a, b, c, gA } = await startCall(t);
  assert.equal(await code(t.app.calls.heartbeat(a.id, c.id)), 'CALL_PEER_INVALID');
  await t.app.calls.accept(b.id, c.id, 'bb22');
  await t.app.calls.confirm(a.id, c.id, gA, 'fp');
  t.clock.advance(25e3);
  await t.app.calls.heartbeat(b.id, c.id);
  t.clock.advance(25e3);
  assert.equal(await t.app.calls.expireRinging(), 0);
  t.clock.advance(6e3);
  assert.equal(await t.app.calls.expireRinging(), 1);
  const r = (await t.db.one('SELECT state, reason FROM phone_calls WHERE id=$1', [c.id]))!;
  assert.deepEqual([r.state, r.reason], ['discarded', 'disconnect']);
  await t.close();
});

test('BR group call video: only the first 1000 video participants get video; screen sharing needs to be in the call', async () => {
  const t = await setup();
  const owner = await t.user();
  const member = await t.user();
  const mg = await t.app.groups.createChannel(owner.id, { title: 'Live', megagroup: true });
  await t.app.groups.addMember(owner.id, mg.id, member.id);
  const call = await t.app.calls.createGroupCall(owner.id, mg.id);
  assert.equal(await code(t.app.calls.present(member.id, call.id)), 'GROUPCALL_JOIN_MISSING');
  await t.db.all('INSERT INTO group_call_participants (call_id, user_id, muted, video) SELECT $1, g, true, true FROM generate_series(1000000, 1000998) g', [call.id]);
  assert.equal((await t.app.calls.joinGroupCall(member.id, call.id, { video: true })).video, true);
  assert.equal((await t.app.calls.joinGroupCall(owner.id, call.id, { video: true })).video, false);
  assert.equal((await t.db.one('SELECT participants FROM group_calls WHERE id=$1', [call.id]))!.participants, 1001);
  assert.equal((await t.app.calls.present(member.id, call.id)).presenting, true);
  await t.close();
});

test('BR live stream: only admins with call rights get the RTMP URL and stream key', async () => {
  const t = await setup();
  const owner = await t.user();
  const member = await t.user();
  const mg = await t.app.groups.createChannel(owner.id, { title: 'Stream', megagroup: true });
  await t.app.groups.addMember(owner.id, mg.id, member.id);
  assert.equal(await code(t.app.calls.getRtmpUrl(member.id, mg.id)), 'CHAT_ADMIN_REQUIRED');
  const r = await t.app.calls.getRtmpUrl(owner.id, mg.id);
  assert.ok(r.url.startsWith('rtmps://') && r.key.length > 0);
  assert.notEqual((await t.app.calls.getRtmpUrl(owner.id, mg.id, true)).key, r.key);
  await t.close();
});

test('BR live location: period is 15 min, 1 h, 8 h or forever; it can be moved only until it ends', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  assert.equal(await code(t.app.media.location(a.id, 1, 1, 600)), 'PERIOD_INVALID');
  assert.equal(new Date((await t.app.media.location(a.id, 1, 1, 0x7fffffff)).live_until).getUTCFullYear(), 9999);
  const geo = await t.app.media.location(a.id, 1, 1, 900);
  const m = await t.app.messages.send(a.id, b.id, { mediaId: geo.id });
  assert.equal((await t.app.media.updateLiveLocation(a.id, m.peer_id, m.id, 2, 2)).lat, 2);
  assert.equal(await code(t.app.media.updateLiveLocation(b.id, m.peer_id, m.id, 3, 3)), 'MESSAGE_AUTHOR_REQUIRED');
  t.clock.advance(901e3);
  assert.equal(await code(t.app.media.updateLiveLocation(a.id, m.peer_id, m.id, 3, 3)), 'MESSAGE_EDIT_TIME_EXPIRED');
  const geo2 = await t.app.media.location(a.id, 1, 1, 3600);
  const m2 = await t.app.messages.send(a.id, b.id, { mediaId: geo2.id });
  await t.app.media.stopLiveLocation(a.id, m2.peer_id, m2.id);
  t.clock.advance(1);
  assert.equal(await code(t.app.media.updateLiveLocation(a.id, m2.peer_id, m2.id, 3, 3)), 'MESSAGE_EDIT_TIME_EXPIRED');
  await t.close();
});

test('BR upload parts: at most 4000 parts free / 8000 Premium; part number inside the file', async () => {
  const t = await setup();
  const a = await t.user();
  const p = await t.user('P', true);
  assert.equal(await code(t.app.media.startUpload(a.id, 4001)), 'FILE_PARTS_INVALID');
  assert.equal(await code(t.app.media.startUpload(a.id, 4000)), 'OK');
  assert.equal(await code(t.app.media.startUpload(p.id, 8001)), 'FILE_PARTS_INVALID');
  assert.equal(await code(t.app.media.startUpload(p.id, 8000)), 'OK');
  const f = await t.app.media.startUpload(a.id, 2);
  assert.equal(await code(t.app.media.savePart(a.id, f, 2, Buffer.alloc(10))), 'FILE_PARTS_INVALID');
  await t.close();
});

test('BR sticker files: static 512 px WEBP/PNG; animated TGS ≤ 64 KB, ≤ 3 s, 60 fps; video WEBM ≤ 256 KB, ≤ 3 s; emoji 100×100', async () => {
  assert.equal(stickerFileOk('static', { mime: 'image/webp', width: 512, height: 300 }), true);
  assert.equal(stickerFileOk('static', { mime: 'image/jpeg', width: 512, height: 512 }), false);
  assert.equal(stickerFileOk('static', { mime: 'image/png', width: 500, height: 500 }), false);
  assert.equal(stickerFileOk('animated', { mime: 'application/x-tgsticker', size_bytes: 60000, duration: 3, fps: 60 }), true);
  assert.equal(stickerFileOk('animated', { mime: 'application/x-tgsticker', size_bytes: 70000, duration: 3, fps: 60 }), false);
  assert.equal(stickerFileOk('animated', { mime: 'application/x-tgsticker', size_bytes: 60000, duration: 3, fps: 30 }), false);
  assert.equal(stickerFileOk('video', { mime: 'video/webm', size_bytes: 200000, duration: 3 }), true);
  assert.equal(stickerFileOk('video', { mime: 'video/webm', size_bytes: 200000, duration: 4 }), false);
  assert.equal(stickerFileOk('emoji', { width: 100, height: 100 }), true);
  assert.equal(stickerFileOk('emoji', { width: 512, height: 512 }), false);
  const t = await setup();
  const u = await t.user();
  const good = await t.app.media.upload(u.id, Buffer.alloc(100), { kind: 'document', mime: 'image/webp', width: 512, height: 512 });
  const bad = await t.app.media.upload(u.id, Buffer.alloc(100), { kind: 'document', mime: 'image/jpeg', width: 512, height: 512 });
  assert.equal(await code(t.app.media.createStickerSet(u.id, { shortName: 'badset', title: 'Bad', kind: 'static', stickers: [{ mediaId: bad.id, emoji: '😀' }] })), 'STICKER_FILE_INVALID');
  await t.app.media.createStickerSet(u.id, { shortName: 'goodset', title: 'Good', kind: 'static', stickers: [{ mediaId: good.id, emoji: '😀' }] });
  assert.equal(await code(t.app.media.createStickerSet(u.id, { shortName: 'goodset', title: 'Again', kind: 'static', stickers: [{ mediaId: good.id, emoji: '😀' }] })), 'SHORTNAME_OCCUPY_FAILED');
  await t.close();
});

test('BR polls: 10 options free / 12 Premium; a quiz needs one correct answer and can be answered once', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  const p = await t.user('P', true);
  const opts = (n: number) => Array.from({ length: n }, (_, i) => `o${i}`);
  assert.equal(await code(t.app.media.createPoll(a.id, { question: 'Q', options: opts(11) })), 'POLL_OPTION_INVALID');
  assert.equal(await code(t.app.media.createPoll(p.id, { question: 'Q', options: opts(12) })), 'OK');
  assert.equal(await code(t.app.media.createPoll(p.id, { question: 'Q', options: opts(13) })), 'POLL_OPTION_INVALID');
  assert.equal(await code(t.app.media.createPoll(a.id, { question: 'Q', options: opts(3), quiz: true })), 'QUIZ_CORRECT_ANSWERS_INVALID');
  const quiz = await t.app.media.createPoll(a.id, { question: '2+2?', options: ['3', '4'], quiz: true, correct: 1 });
  const m = await t.app.messages.send(a.id, b.id, { mediaId: quiz.id });
  assert.equal(await code(t.app.media.vote(b.id, m.peer_id, m.id, [5])), 'POLL_OPTION_INVALID');
  await t.app.media.vote(b.id, m.peer_id, m.id, [1]);
  assert.equal(await code(t.app.media.vote(b.id, m.peer_id, m.id, [0])), 'ALREADY_VOTED');
  await t.app.media.closePoll(a.id, quiz.id);
  assert.equal(await code(t.app.media.vote(a.id, m.peer_id, m.id, [1])), 'POLL_CLOSED');
  await t.close();
});

const secretPair = async (t: Awaited<ReturnType<typeof setup>>) => {
  const a = await t.user();
  const b = await t.user();
  const sc = await t.app.secret.request(a.id, 'pa', b.id, '0a1b2c');
  await t.app.secret.accept(b.id, 'pb', sc.id, '3d4e5f', 'fp1');
  return { a, b, id: sc.id };
};

test('BR secret chat DH: g_a and g_b must satisfy 1 < g < p - 1', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  const p = BigInt('0x' + getDiffieHellman('modp14').getPrime('hex'));
  for (const bad of ['1', '0', 'zz', (p - 1n).toString(16)]) assert.equal(await code(t.app.secret.request(a.id, 'pa', b.id, bad)), 'DH_G_A_INVALID');
  const sc = await t.app.secret.request(a.id, 'pa', b.id, '0a1b2c');
  assert.equal(await code(t.app.secret.accept(b.id, 'pb', sc.id, p.toString(16), 'fp')), 'DH_G_B_INVALID');
  await t.close();
});

test('BR secret chat timer: self-destruct 0 to 604800 seconds, announced to the other device', async () => {
  const t = await setup();
  const { a, b, id } = await secretPair(t);
  assert.equal(await code(t.app.secret.setTtl(a.id, 'pa', id, 604801)), 'TTL_PERIOD_INVALID');
  assert.equal(await code(t.app.secret.setTtl(a.id, 'pa', id, -1)), 'TTL_PERIOD_INVALID');
  await t.app.secret.setTtl(a.id, 'pa', id, 60);
  assert.equal((await t.db.one('SELECT ttl_seconds FROM secret_chats WHERE id=$1', [id]))!.ttl_seconds, 60);
  assert.equal((t.app.ctx.bus.sentTo(b.id, 'encryptedService').at(-1) as any).action, 'setMessageTTL');
  await t.close();
});

test('BR secret chat screenshot: the other device is notified', async () => {
  const t = await setup();
  const { a, b, id } = await secretPair(t);
  await t.app.secret.screenshot(b.id, 'pb', id);
  assert.equal((t.app.ctx.bus.sentTo(a.id, 'encryptedService').at(-1) as any).action, 'screenshotMessages');
  assert.equal(await code(t.app.secret.screenshot(b.id, 'other-device', id)), 'ENCRYPTION_ID_INVALID');
  await t.close();
});

test('BR secret chat re-key: due after 100 messages; messages still flow while rekeying; the counter resets', async () => {
  const t = await setup();
  const { a, b, id } = await secretPair(t);
  assert.equal(await code(t.app.secret.requestRekey(a.id, 'pa', id, '0a1b2c')), 'REKEY_NOT_DUE');
  for (let i = 0; i < 100; i++) await t.app.secret.send(a.id, 'pa', id, 'AAAA');
  assert.equal(t.app.ctx.bus.sentTo(a.id, 'encryptionRekeyRequired').length, 1);
  assert.equal((await t.app.secret.requestRekey(a.id, 'pa', id, '0a1b2c')).state, 'rekeying');
  assert.equal(await code(t.app.secret.send(b.id, 'pb', id, 'BBBB')), 'OK');
  const r = await t.app.secret.acceptRekey(b.id, 'pb', id, '3d4e5f', 'fp2');
  assert.deepEqual([r.state, r.msg_count, r.key_fingerprint], ['ready', 0, 'fp2']);
  assert.equal(await code(t.app.secret.requestRekey(a.id, 'pa', id, '0a1b2c')), 'REKEY_NOT_DUE');
  await t.close();
});

test('BR secret chat re-key: due 7 days after the last key exchange', async () => {
  const t = await setup();
  const { a, id } = await secretPair(t);
  t.clock.advance(7 * 86400e3 - 1000);
  assert.equal(await code(t.app.secret.requestRekey(a.id, 'pa', id, '0a1b2c')), 'REKEY_NOT_DUE');
  t.clock.advance(2000);
  assert.equal(await code(t.app.secret.requestRekey(a.id, 'pa', id, '0a1b2c')), 'OK');
  await t.close();
});
