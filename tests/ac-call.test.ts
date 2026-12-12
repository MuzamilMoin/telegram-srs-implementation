import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { code, setup } from './helpers.js';

const h = (s: string) => createHash('sha256').update(s).digest('hex');

test('AC-CALL-01.1/.2: One-to-one voice or video call', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  // .1 request, accept, confirm
  const c = await t.app.calls.request(a.id, b.id, h('aa11'), true);
  await t.app.calls.accept(b.id, c.id, 'bb22');
  const r = await t.app.calls.confirm(a.id, c.id, 'aa11', 'fp');
  assert.equal(r.connection, 'p2p');
  assert.equal(r.call.video, true);
  await t.app.calls.discard(a.id, c.id);
  // .2 g_a does not match its hash
  const c2 = await t.app.calls.request(b.id, a.id, h('cc33'));
  await t.app.calls.accept(a.id, c2.id, 'dd44');
  assert.equal(await code(t.app.calls.confirm(b.id, c2.id, 'wrong', 'fp')), 'CALL_PROTOCOL_HASH_INVALID');
  // .2 blocked; privacy forbids calls
  const x = await t.user();
  const y = await t.user();
  await t.app.profile.block(y.id, x.id);
  assert.equal(await code(t.app.calls.request(x.id, y.id, h('1'))), 'USER_IS_BLOCKED');
  const z = await t.user();
  await t.app.profile.setPrivacy(z.id, 'calls', 'nobody');
  assert.equal(await code(t.app.calls.request(x.id, z.id, h('1'))), 'USER_PRIVACY_RESTRICTED');
  await t.close();
});

test('AC-CALL-02.1/.2: Group voice chat', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  const out = await t.user();
  const mg = await t.app.groups.createChannel(a.id, { title: 'G', megagroup: true });
  await t.app.groups.addMember(a.id, mg.id, b.id);
  // .2 a member cannot start it
  assert.equal(await code(t.app.calls.createGroupCall(b.id, mg.id)), 'CHAT_ADMIN_REQUIRED');
  // .1 admin starts a join-muted call; members join muted
  const gc = await t.app.calls.createGroupCall(a.id, mg.id, { joinMuted: true });
  assert.equal((await t.app.calls.joinGroupCall(b.id, gc.id)).muted, true);
  // .2 a non-member cannot join
  assert.equal(await code(t.app.calls.joinGroupCall(out.id, gc.id)), 'GROUPCALL_FORBIDDEN');
  await t.close();
});

test('AC-CALL-03.1/.2: Share the screen', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  const mg = await t.app.groups.createChannel(a.id, { title: 'G', megagroup: true });
  await t.app.groups.addMember(a.id, mg.id, b.id);
  const gc = await t.app.calls.createGroupCall(a.id, mg.id);
  // .2 must join first
  assert.equal(await code(t.app.calls.present(b.id, gc.id)), 'GROUPCALL_JOIN_MISSING');
  // .1 a participant presents
  await t.app.calls.joinGroupCall(b.id, gc.id, { video: true });
  assert.equal((await t.app.calls.present(b.id, gc.id)).presenting, true);
  await t.close();
});

test('AC-CALL-04.1/.2: Live stream over RTMP', async () => {
  const t = await setup();
  const a = await t.user();
  const s = await t.user();
  const ch = await t.app.groups.createChannel(a.id, { title: 'Live' });
  await t.app.profile.setUsername(a.id, 'livechan', ch.id);
  await t.app.groups.join(s.id, { username: 'livechan' });
  // .1 URL and key; the encoder connects with the key
  const { url, key } = await t.app.calls.getRtmpUrl(a.id, ch.id);
  assert.match(url, /^rtmps:\/\//);
  assert.ok(await t.app.calls.rtmpIngest(key));
  // .2 a subscriber cannot get the key; a wrong key is rejected
  assert.equal(await code(t.app.calls.getRtmpUrl(s.id, ch.id)), 'CHAT_ADMIN_REQUIRED');
  assert.equal(await code(t.app.calls.rtmpIngest('nope')), 'STREAM_KEY_INVALID');
  await t.close();
});

test('AC-CALL-05.1/.2: Round video messages', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  const mk = () => t.app.media.upload(a.id, Buffer.from('round-video'), { kind: 'round', mime: 'video/mp4', duration: 10 });
  // .1 send and transcribe
  const r1 = await mk();
  const m = await t.app.messages.send(a.id, b.id, { mediaId: r1.id });
  assert.equal(Number(m.media_id), r1.id);
  assert.match(await t.app.media.transcribe(b.id, r1.id), /transcript/);
  // .2 a free user's third transcription in a week
  await t.app.media.transcribe(b.id, (await mk()).id);
  assert.equal(await code(t.app.media.transcribe(b.id, (await mk()).id)), 'PREMIUM_ACCOUNT_REQUIRED');
  await t.close();
});

test('AC-CALL-06.1/.2: Voice messages', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  // .1 voice with waveform, transcribed
  const v = await t.app.media.upload(a.id, Buffer.from('ogg-voice'), { kind: 'voice', mime: 'audio/ogg', duration: 4, waveform: 'AAEC' });
  await t.app.messages.send(a.id, b.id, { mediaId: v.id });
  assert.equal(v.waveform, 'AAEC');
  assert.match(await t.app.media.transcribe(b.id, v.id), /transcript/);
  // .2 only voice and round video can be transcribed
  const p = await t.app.media.upload(a.id, Buffer.from('img'), { kind: 'photo', mime: 'image/jpeg' });
  assert.equal(await code(t.app.media.transcribe(b.id, p.id)), 'MEDIA_TYPE_INVALID');
  await t.close();
});
