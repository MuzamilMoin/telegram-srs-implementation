import assert from 'node:assert/strict';
import { test } from 'node:test';
import { code, setup } from './helpers.js';

const PART = 512 * 1024;

test('AC-MED-01.1/.2: Send files of any type', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  // .1 a two-part file comes back byte for byte
  const bytes = Buffer.concat([Buffer.alloc(PART, 1), Buffer.from('tail')]);
  const doc = await t.app.media.upload(a.id, bytes, { kind: 'document', mime: 'application/zip', fileName: 'a.zip' });
  await t.app.messages.send(a.id, b.id, { mediaId: doc.id });
  assert.ok((await t.app.media.download(b.id, doc.id)).equals(bytes));
  // .2 commit with a missing part
  const id = await t.app.media.startUpload(a.id, 2);
  await t.app.media.savePart(a.id, id, 0, Buffer.alloc(PART));
  assert.equal(await code(t.app.media.commit(a.id, id, { kind: 'document' })), 'FILE_PART_MISSING');
  await t.close();
});

test('AC-MED-02.1/.2: Files up to 2 GB', async () => {
  const t = await setup();
  const a = await t.user();
  // .1 4000 parts of 512 KB
  assert.ok(await t.app.media.startUpload(a.id, 4000));
  // .2 4001 parts; a middle part of the wrong size
  assert.equal(await code(t.app.media.startUpload(a.id, 4001)), 'FILE_PARTS_INVALID');
  const id = await t.app.media.startUpload(a.id, 3);
  assert.equal(await code(t.app.media.savePart(a.id, id, 0, Buffer.alloc(1000))), 'FILE_PART_SIZE_INVALID');
  await t.close();
});

test('AC-MED-03.1/.2: Photos and videos, compressed or not', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  // .1 both flags are stored; the bytes are unchanged
  const raw = Buffer.from('original-photo-bytes');
  const c = await t.app.media.upload(a.id, raw, { kind: 'photo', mime: 'image/jpeg', compressed: true });
  const u = await t.app.media.upload(a.id, raw, { kind: 'photo', mime: 'image/jpeg', compressed: false });
  assert.equal(c.compressed, true);
  assert.equal(u.compressed, false);
  assert.ok((await t.app.media.download(a.id, u.id)).equals(raw));
  // .2 caption over the limit
  assert.equal(await code(t.app.messages.send(a.id, b.id, { mediaId: c.id, text: 'c'.repeat(1025) })), 'MEDIA_CAPTION_TOO_LONG');
  await t.close();
});

test('AC-MED-04.1/.2: Edit a photo before sending', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  // .1 the edited image is a new media item with its own spoiler flag; the original is unchanged
  const orig = await t.app.media.upload(a.id, Buffer.from('orig'), { kind: 'photo', mime: 'image/jpeg' });
  const edited = await t.app.media.upload(a.id, Buffer.from('cropped'), { kind: 'photo', mime: 'image/jpeg', spoiler: true });
  await t.app.messages.send(a.id, b.id, { mediaId: edited.id });
  assert.notEqual(edited.id, orig.id);
  assert.equal(edited.spoiler, true);
  assert.equal((await t.app.media.download(a.id, orig.id)).toString(), 'orig');
  // .2 caption over the limit
  assert.equal(await code(t.app.messages.send(a.id, b.id, { mediaId: edited.id, text: 'c'.repeat(1025) })), 'MEDIA_CAPTION_TOO_LONG');
  await t.close();
});

test('AC-MED-05.1/.2: Sticker sets', async () => {
  const t = await setup();
  const a = await t.user();
  const img = await t.app.media.upload(a.id, Buffer.from('png'), { kind: 'photo', mime: 'image/png', width: 512, height: 512 });
  const bad = await t.app.media.upload(a.id, Buffer.from('jpg'), { kind: 'photo', mime: 'image/jpeg', width: 300, height: 300 });
  // .2 a file that breaks the static sticker rules
  assert.equal(await code(t.app.media.createStickerSet(a.id, { shortName: 'mine', title: 'Mine', kind: 'static', stickers: [{ mediaId: bad.id, emoji: '😀' }] })), 'STICKER_FILE_INVALID');
  // .1 a valid set is created
  await t.app.media.createStickerSet(a.id, { shortName: 'mine', title: 'Mine', kind: 'static', stickers: [{ mediaId: img.id, emoji: '😀' }] });
  assert.equal((await t.app.media.stickerSet('mine')).stickers.length, 1);
  // .2 short name taken
  assert.equal(await code(t.app.media.createStickerSet(a.id, { shortName: 'mine', title: 'Again', kind: 'static', stickers: [{ mediaId: img.id, emoji: '😀' }] })), 'SHORTNAME_OCCUPY_FAILED');
  await t.close();
});

test('AC-MED-06.1/.2: Save and send GIFs', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  // .1 save and send
  const gif = await t.app.media.upload(a.id, Buffer.from('gif'), { kind: 'gif', mime: 'video/mp4' });
  await t.app.media.saveGif(a.id, gif.id);
  assert.deepEqual((await t.app.media.savedGifs(a.id)).map((r) => Number(r.media_id)), [gif.id]);
  assert.equal(await code(t.app.messages.send(a.id, b.id, { mediaId: gif.id })), 'OK');
  // .2 not a GIF
  const photo = await t.app.media.upload(a.id, Buffer.from('img'), { kind: 'photo', mime: 'image/jpeg' });
  assert.equal(await code(t.app.media.saveGif(a.id, photo.id)), 'GIF_ID_INVALID');
  // .2 at 200 the oldest is dropped
  await t.db.all(`DELETE FROM saved_gifs WHERE user_id=$1`, [a.id]);
  const ids = await t.db.all(`INSERT INTO media (owner_id, kind) SELECT $1, 'gif' FROM generate_series(1,200) RETURNING id`, [a.id]);
  for (const [i, r] of ids.entries()) await t.db.all('INSERT INTO saved_gifs VALUES ($1,$2,$3)', [a.id, r.id, new Date(+t.clock.now() - (300 - i) * 1000)]);
  await t.app.media.saveGif(a.id, gif.id);
  const saved = (await t.app.media.savedGifs(a.id)).map((r) => Number(r.media_id));
  assert.equal(saved.length, 200);
  assert.ok(!saved.includes(Number(ids[0].id)));
  await t.close();
});

test('AC-MED-07.1/.2: Live location', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  // .1 shared for 15 minutes and moved
  const geo = await t.app.media.location(a.id, 51.5, -0.12, 900);
  const m = await t.app.messages.send(a.id, b.id, { mediaId: geo.id });
  assert.equal((await t.app.media.updateLiveLocation(a.id, b.id, m.id, 51.6, -0.1)).lat, 51.6);
  assert.equal(t.app.ctx.bus.sentTo(b.id, 'editMessage').length, 1);
  // .2 bad period, bad point, after it ends
  assert.equal(await code(t.app.media.location(a.id, 1, 1, 100)), 'PERIOD_INVALID');
  assert.equal(await code(t.app.media.location(a.id, 91, 0)), 'GEO_POINT_INVALID');
  t.clock.advance(901e3);
  assert.equal(await code(t.app.media.updateLiveLocation(a.id, b.id, m.id, 51.7, -0.1)), 'MESSAGE_EDIT_TIME_EXPIRED');
  await t.close();
});

test('AC-MED-08.1/.2: Share a contact', async () => {
  const t = await setup();
  const a = await t.user();
  const b = await t.user();
  // .1 contact card sent
  const card = await t.app.media.contact(a.id, { phone: '+15551234567', firstName: 'Sam' });
  const m = await t.app.messages.send(a.id, b.id, { mediaId: card.id });
  assert.equal((await t.db.one('SELECT contact FROM media WHERE id=$1', [m.media_id]))!.contact.firstName, 'Sam');
  // .2 blocked by the recipient
  await t.app.profile.block(b.id, a.id);
  assert.equal(await code(t.app.messages.send(a.id, b.id, { mediaId: card.id })), 'USER_IS_BLOCKED');
  await t.close();
});
