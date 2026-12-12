import { randomBytes } from 'node:crypto';
import { fail } from '../domain/errors.js';
import { LIMITS, pick } from '../domain/rules.js';
import type { Row } from '../infra/db.js';
import { type Ctx, A, J, isPremium } from './context.js';
import type { MessageService } from './messages.js';

export interface MediaMeta {
  kind: string; mime?: string; fileName?: string; duration?: number; width?: number; height?: number;
  spoiler?: boolean; compressed?: boolean; waveform?: string; fps?: number;
}

/** LST StickerService.createSet: per-kind file rules (format, size, dimensions, duration). */
export function stickerFileOk(kind: string, m: Row): boolean {
  const size = Number(m.size_bytes ?? 0);
  switch (kind) {
    case 'static': return ['image/webp', 'image/png'].includes(m.mime) && Math.max(m.width ?? 0, m.height ?? 0) === 512;
    case 'animated': return m.mime === 'application/x-tgsticker' && size <= 64 * 1024 && (m.duration ?? 0) <= 3 && m.fps === 60;
    case 'video': return m.mime === 'video/webm' && size <= 256 * 1024 && (m.duration ?? 0) <= 3;
    case 'emoji': return m.width === 100 && m.height === 100;
    default: return false;
  }
}

/** Module 5: chunked upload (512 KB parts, 2 GB free / 4 GB Premium), polls and quizzes, stickers, GIFs, location, transcription. */
export class MediaService {
  constructor(private readonly ctx: Ctx, private readonly msgs: MessageService) {}

  async startUpload(uid: number, totalParts: number): Promise<string> {
    const premium = await isPremium(this.ctx, uid);
    // LST savePart: at most 4000 parts of 512 KB (2 GB) free, 8000 (4 GB) Premium.
    if (!Number.isInteger(totalParts) || totalParts < 1 || totalParts > pick(premium, LIMITS.uploadParts)) fail('FILE_PARTS_INVALID');
    if (totalParts * LIMITS.partBytes > pick(premium, LIMITS.fileBytes)) fail('FILE_TOO_BIG');
    const fileId = randomBytes(12).toString('hex');
    await this.ctx.db.all('INSERT INTO upload_files (file_id, owner_id, total_parts) VALUES ($1,$2,$3)', [fileId, uid, totalParts]);
    return fileId;
  }

  async savePart(uid: number, fileId: string, part: number, bytes: Buffer): Promise<void> {
    const f = await this.ctx.db.one('SELECT * FROM upload_files WHERE file_id=$1 AND owner_id=$2', [fileId, uid]);
    if (!f) fail('FILE_ID_INVALID');
    if (!Number.isInteger(part) || part < 0 || part >= f!.total_parts) fail('FILE_PARTS_INVALID');
    if (bytes.length > LIMITS.partBytes || (part < f!.total_parts - 1 && bytes.length !== LIMITS.partBytes)) fail('FILE_PART_SIZE_INVALID');
    await this.ctx.gw.storage.put(`parts/${fileId}/${part}`, bytes);
    if (!f!.received.includes(part)) {
      await this.ctx.db.all('UPDATE upload_files SET received=array_append(received,$2::int), size_bytes=size_bytes+$3 WHERE file_id=$1', [fileId, part, bytes.length]);
    }
  }

  async commit(uid: number, fileId: string, meta: MediaMeta): Promise<Row> {
    const { db, gw } = this.ctx;
    const f = (await db.one('SELECT * FROM upload_files WHERE file_id=$1 AND owner_id=$2', [fileId, uid])) ?? fail('FILE_ID_INVALID');
    const missing = Array.from({ length: f.total_parts }, (_, i) => i).filter((i) => !f.received.includes(i));
    if (missing.length) fail('FILE_PART_MISSING', String(missing[0]));
    const parts: Buffer[] = [];
    for (let i = 0; i < f.total_parts; i++) parts.push((await gw.storage.get(`parts/${fileId}/${i}`))!);
    const key = `media/${fileId}`;
    await gw.storage.put(key, Buffer.concat(parts));
    await db.all('DELETE FROM upload_files WHERE file_id=$1', [fileId]);
    return this.insertMedia(uid, { ...meta, storage_key: key, size_bytes: f.size_bytes });
  }

  /** Single-part convenience for small files. */
  async upload(uid: number, bytes: Buffer, meta: MediaMeta): Promise<Row> {
    const parts = Math.max(1, Math.ceil(bytes.length / LIMITS.partBytes));
    const id = await this.startUpload(uid, parts);
    for (let i = 0; i < parts; i++) await this.savePart(uid, id, i, bytes.subarray(i * LIMITS.partBytes, (i + 1) * LIMITS.partBytes));
    return this.commit(uid, id, meta);
  }

  private async insertMedia(uid: number, m: Record<string, unknown>): Promise<Row> {
    return (await this.ctx.db.one(
      `INSERT INTO media (owner_id, kind, storage_key, mime, file_name, size_bytes, duration, width, height, waveform, spoiler, compressed, lat, lng, live_until, stars_price, paid_items, contact, premium, fps)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::text::bigint[],$18::text::jsonb,$19,$20) RETURNING *`,
      [uid, m.kind, m.storage_key ?? null, m.mime ?? null, m.fileName ?? null, m.size_bytes ?? null, m.duration ?? null, m.width ?? null, m.height ?? null,
        m.waveform ?? null, !!m.spoiler, !!m.compressed, m.lat ?? null, m.lng ?? null, m.live_until ?? null, m.stars_price ?? null,
        m.paid_items ? A(m.paid_items as number[]) : null, m.contact ? J(m.contact) : null, !!m.premium, m.fps ?? null],
    ))!;
  }

  /**
   * LST download policy: parts are 512 KB; free accounts are throttled and fetch fewer parts at once,
   * Premium downloads at full speed (no throttle, more parallel parts).
   */
  async downloadLimits(uid: number): Promise<{ partBytes: number; parallelParts: number; throttled: boolean }> {
    const premium = await isPremium(this.ctx, uid);
    return { partBytes: LIMITS.partBytes, parallelParts: premium ? 8 : 2, throttled: !premium };
  }
  /** Download: paid media only for the owner or a buyer. */
  async download(uid: number, mediaId: number): Promise<Buffer> {
    const { db, gw } = this.ctx;
    const m = (await db.one('SELECT * FROM media WHERE id=$1', [mediaId])) ?? fail('MEDIA_INVALID');
    const parent = await db.one(`SELECT id, owner_id FROM media WHERE kind='paid' AND $1::bigint = ANY(paid_items)`, [mediaId]);
    if (parent && parent.owner_id !== uid && !(await db.one('SELECT 1 FROM paid_media_purchases WHERE user_id=$1 AND media_id=$2', [uid, parent.id]))) fail('PAYMENT_REQUIRED');
    return (await gw.storage.get(m.storage_key ?? '')) ?? fail('FILE_REFERENCE_EXPIRED');
  }

  /** LST LocationService.live: live periods are 15 min, 1 h, 8 h or forever (0x7FFFFFFF). */
  async location(uid: number, lat: number, lng: number, livePeriodSec?: number): Promise<Row> {
    if (Math.abs(lat) > 90 || Math.abs(lng) > 180) fail('GEO_POINT_INVALID');
    if (livePeriodSec !== undefined && !(LIMITS.liveLocationSec as readonly number[]).includes(livePeriodSec)) fail('PERIOD_INVALID');
    const forever = livePeriodSec === 0x7fffffff;
    const live_until = livePeriodSec ? (forever ? new Date('9999-12-31T00:00:00Z') : new Date(+this.ctx.clock.now() + livePeriodSec * 1000)) : null;
    return this.insertMedia(uid, { kind: livePeriodSec ? 'geo_live' : 'geo', lat, lng, live_until });
  }

  private async liveMessage(uid: number, peerId: number, msgId: number): Promise<{ msg: Row; media: Row; peerId: number }> {
    const peer = await this.msgs.readable(uid, peerId);
    const msg = (await this.msgs.get(peer.id, msgId)) ?? fail('MESSAGE_ID_INVALID');
    if (Number(msg.from_id) !== uid) fail('MESSAGE_AUTHOR_REQUIRED');
    const media = await this.ctx.db.one(`SELECT * FROM media WHERE id=$1 AND kind='geo_live'`, [msg.media_id]);
    return { msg, media: media ?? fail('MESSAGE_ID_INVALID'), peerId: peer.id };
  }

  /** LST update: a live location can be moved until live_until. */
  async updateLiveLocation(uid: number, peerId: number, msgId: number, lat: number, lng: number): Promise<Row> {
    const { msg, media, peerId: pid } = await this.liveMessage(uid, peerId, msgId);
    if (Math.abs(lat) > 90 || Math.abs(lng) > 180) fail('GEO_POINT_INVALID');
    if (this.ctx.clock.now() > new Date(media.live_until)) fail('MESSAGE_EDIT_TIME_EXPIRED');
    const r = (await this.ctx.db.one('UPDATE media SET lat=$2, lng=$3 WHERE id=$1 RETURNING *', [media.id, lat, lng]))!;
    await this.publishEdit(pid, msg, r);
    return r;
  }

  /** LST stop: ends sharing now. */
  async stopLiveLocation(uid: number, peerId: number, msgId: number): Promise<Row> {
    const { msg, media, peerId: pid } = await this.liveMessage(uid, peerId, msgId);
    const r = (await this.ctx.db.one('UPDATE media SET live_until=least(live_until, $2) WHERE id=$1 RETURNING *', [media.id, this.ctx.clock.now()]))!;
    await this.publishEdit(pid, msg, r);
    return r;
  }

  private async publishEdit(peerId: number, msg: Row, media: Row): Promise<void> {
    const rows = await this.ctx.db.all('SELECT user_id FROM dialogs WHERE peer_id=$1', [peerId]);
    for (const r of rows) this.ctx.bus.publish(r.user_id, { type: 'editMessage', peerId, message: msg, media });
  }

  async contact(uid: number, c: { phone: string; firstName: string; lastName?: string }): Promise<Row> {
    return this.insertMedia(uid, { kind: 'contact', contact: c });
  }

  /** LST createPoll: 2-10 options (12 Premium); a quiz has exactly one correct option and cannot be multiple-choice. */
  async createPoll(uid: number, p: { question: string; options: string[]; anonymous?: boolean; multiple?: boolean; quiz?: boolean; correct?: number; solution?: string; closeDate?: Date }): Promise<Row> {
    const { db } = this.ctx;
    if (!p.question.trim() || p.question.length > 255) fail('POLL_QUESTION_INVALID');
    const max = pick(await isPremium(this.ctx, uid), LIMITS.pollOptions);
    if (p.options.length < LIMITS.pollOptionsMin || p.options.length > max || p.options.some((o) => !o.trim() || o.length > 100)) fail('POLL_OPTION_INVALID');
    if (p.quiz && (p.multiple || p.correct === undefined || p.correct < 0 || p.correct >= p.options.length)) fail('QUIZ_CORRECT_ANSWERS_INVALID');
    if (p.closeDate && p.closeDate <= this.ctx.clock.now()) fail('POLL_CLOSE_DATE_INVALID');
    const m = await this.insertMedia(uid, { kind: 'poll' });
    await db.all('INSERT INTO polls (media_id, question, anonymous, multiple, quiz, solution, close_date) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [m.id, p.question, p.anonymous ?? true, !!p.multiple, !!p.quiz, p.solution ?? null, p.closeDate ?? null]);
    for (const [i, t] of p.options.entries()) await db.all('INSERT INTO poll_answers VALUES ($1,$2,$3,$4)', [m.id, i, t, !!p.quiz && i === p.correct]);
    return m;
  }

  async vote(uid: number, peerId: number, msgId: number, options: number[]): Promise<Row> {
    const { db, clock } = this.ctx;
    const peer = await this.msgs.readable(uid, peerId);
    const msg = (await this.msgs.get(peer.id, msgId)) ?? fail('MESSAGE_ID_INVALID');
    const poll = (await db.one('SELECT * FROM polls WHERE media_id=$1', [msg.media_id])) ?? fail('MESSAGE_POLL_INVALID');
    if (poll.closed || (poll.close_date && new Date(poll.close_date) <= clock.now())) fail('POLL_CLOSED');
    if (!options.length) fail('POLL_OPTION_INVALID');
    if (!poll.multiple && options.length > 1) fail('POLL_OPTION_INVALID');
    const count = (await db.one('SELECT count(*)::int AS n FROM poll_answers WHERE poll_id=$1', [poll.media_id]))!.n;
    if (options.some((o) => o < 0 || o >= count)) fail('POLL_OPTION_INVALID');
    const voted = await db.one('SELECT 1 FROM poll_votes WHERE poll_id=$1 AND user_id=$2', [poll.media_id, uid]);
    if (voted && poll.quiz) fail('ALREADY_VOTED');
    await db.all('DELETE FROM poll_votes WHERE poll_id=$1 AND user_id=$2', [poll.media_id, uid]);
    for (const o of new Set(options)) await db.all('INSERT INTO poll_votes VALUES ($1,$2,$3)', [poll.media_id, uid, o]);
    return this.results(uid, poll.media_id);
  }

  /** Results; voter lists only for public polls; correct answer revealed to quiz voters. */
  async results(uid: number, pollId: number): Promise<Row> {
    const { db } = this.ctx;
    const poll = (await db.one('SELECT * FROM polls WHERE media_id=$1', [pollId])) ?? fail('MESSAGE_POLL_INVALID');
    const voted = !!(await db.one('SELECT 1 FROM poll_votes WHERE poll_id=$1 AND user_id=$2', [pollId, uid]));
    const answers = await db.all(
      `SELECT a.option, a.text, a.correct, count(v.user_id)::int AS votes, coalesce(array_agg(v.user_id) FILTER (WHERE v.user_id IS NOT NULL), '{}') AS voters
       FROM poll_answers a LEFT JOIN poll_votes v ON v.poll_id=a.poll_id AND v.option=a.option WHERE a.poll_id=$1 GROUP BY a.option, a.text, a.correct ORDER BY a.option`,
      [pollId],
    );
    const total = (await db.one('SELECT count(DISTINCT user_id)::int AS n FROM poll_votes WHERE poll_id=$1', [pollId]))!.n;
    return {
      question: poll.question, closed: poll.closed, total,
      solution: poll.quiz && (voted || poll.closed) ? poll.solution : null,
      answers: answers.map((a) => ({ option: a.option, text: a.text, votes: a.votes, correct: poll.quiz && (voted || poll.closed) ? a.correct : undefined, voters: poll.anonymous ? undefined : a.voters })),
    };
  }

  async closePoll(uid: number, pollId: number): Promise<void> {
    const r = await this.ctx.db.all('UPDATE polls SET closed=true WHERE media_id=$1 AND media_id IN (SELECT id FROM media WHERE owner_id=$2) RETURNING media_id', [pollId, uid]);
    if (!r.length) fail('MESSAGE_AUTHOR_REQUIRED');
  }

  /** Voice/video-note transcription: unlimited for Premium, 2 per week otherwise. Cached per media. */
  async transcribe(uid: number, mediaId: number): Promise<string> {
    const { db, clock, gw } = this.ctx;
    const m = (await db.one('SELECT * FROM media WHERE id=$1', [mediaId])) ?? fail('MEDIA_INVALID');
    if (!['voice', 'round'].includes(m.kind)) fail('MEDIA_TYPE_INVALID');
    const already = await db.one('SELECT 1 FROM transcriptions WHERE user_id=$1 AND media_id=$2', [uid, mediaId]);
    if (!already && !(await isPremium(this.ctx, uid))) {
      const n = (await db.one('SELECT count(*)::int AS n FROM transcriptions WHERE user_id=$1 AND at > $2', [uid, new Date(+clock.now() - 7 * 86400e3)]))!.n;
      if (n >= LIMITS.transcribePerWeek) fail('PREMIUM_ACCOUNT_REQUIRED');
    }
    let text: string = m.transcription;
    if (!text) {
      text = await gw.transcriber.transcribe((await gw.storage.get(m.storage_key)) ?? Buffer.alloc(0));
      await db.all('UPDATE media SET transcription=$2 WHERE id=$1', [mediaId, text]);
    }
    await db.all('INSERT INTO transcriptions VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [uid, mediaId, clock.now()]);
    return text;
  }

  /** Paid media album: price 1-2500 Stars (also a schema CHECK). */
  async createPaidMedia(uid: number, itemIds: number[], stars: number): Promise<Row> {
    if (!itemIds.length || itemIds.length > 10) fail('MEDIA_INVALID');
    if (stars < LIMITS.starsMin || stars > LIMITS.starsMax) fail('STARS_AMOUNT_INVALID');
    for (const id of itemIds) {
      const m = await this.ctx.db.one('SELECT owner_id, kind FROM media WHERE id=$1', [id]);
      if (!m || m.owner_id !== uid || !['photo', 'video'].includes(m.kind)) fail('MEDIA_INVALID');
    }
    return this.insertMedia(uid, { kind: 'paid', stars_price: stars, paid_items: itemIds });
  }

  /** Saved GIFs: 200 free / 400 Premium; the oldest drops off when full. */
  async saveGif(uid: number, mediaId: number): Promise<void> {
    const { db, clock } = this.ctx;
    const m = await db.one('SELECT kind FROM media WHERE id=$1', [mediaId]);
    if (m?.kind !== 'gif') fail('GIF_ID_INVALID');
    await db.all('INSERT INTO saved_gifs VALUES ($1,$2,$3) ON CONFLICT (user_id, media_id) DO UPDATE SET saved_at=$3', [uid, mediaId, clock.now()]);
    const limit = pick(await isPremium(this.ctx, uid), LIMITS.savedGifs);
    await db.all('DELETE FROM saved_gifs WHERE user_id=$1 AND media_id NOT IN (SELECT media_id FROM saved_gifs WHERE user_id=$1 ORDER BY saved_at DESC LIMIT $2)', [uid, limit]);
  }

  async savedGifs(uid: number): Promise<Row[]> {
    return this.ctx.db.all('SELECT media_id FROM saved_gifs WHERE user_id=$1 ORDER BY saved_at DESC', [uid]);
  }

  async createStickerSet(uid: number, s: { shortName: string; title: string; kind: string; stickers: { mediaId: number; emoji: string }[] }): Promise<Row> {
    const { db } = this.ctx;
    if (!/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(s.shortName)) fail('SHORT_NAME_INVALID');
    if (!s.stickers.length || s.stickers.length > 120) fail('STICKERS_EMPTY');
    if (await db.one('SELECT 1 FROM sticker_sets WHERE short_name=$1', [s.shortName])) fail('SHORTNAME_OCCUPY_FAILED');
    for (const st of s.stickers) {
      const m = (await db.one('SELECT * FROM media WHERE id=$1 AND owner_id=$2', [st.mediaId, uid])) ?? fail('STICKER_FILE_INVALID');
      if (!stickerFileOk(s.kind, m)) fail('STICKER_FILE_INVALID');
    }
    const set = (await db.one('INSERT INTO sticker_sets (short_name, title, owner_id, kind) VALUES ($1,$2,$3,$4) RETURNING *', [s.shortName, s.title, uid, s.kind]))!;
    for (const st of s.stickers) {
      await db.all(`UPDATE media SET kind='sticker' WHERE id=$1 AND owner_id=$2`, [st.mediaId, uid]);
      await db.all('INSERT INTO stickers VALUES ($1,$2,$3)', [set.id, st.mediaId, st.emoji]);
    }
    return set;
  }

  async stickerSet(shortName: string): Promise<Row> {
    const set = (await this.ctx.db.one('SELECT * FROM sticker_sets WHERE short_name=$1', [shortName])) ?? fail('STICKERSET_INVALID');
    return { ...set, stickers: await this.ctx.db.all('SELECT media_id, emoji FROM stickers WHERE set_id=$1', [set.id]) };
  }

  /** Marks a media as Premium-only (e.g. premium stickers); sending it requires Premium. */
  async markPremium(mediaId: number): Promise<void> {
    await this.ctx.db.all('UPDATE media SET premium=true WHERE id=$1', [mediaId]);
  }
}
