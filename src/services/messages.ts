import { fail } from '../domain/errors.js';
import { ADMIN, BANNED, LIMITS, pick } from '../domain/rules.js';
import type { Row } from '../infra/db.js';
import {
  type Access, type Ctx, type Peer, J, access, adminLog, canSee, getUser, isBlockedBy, isContact, isPremium, members, otherUser, peerById, resolvePeer, secs,
} from './context.js';

/** Stand-in for the anti-spam model: a link plus a typical spam phrase scores above the threshold. */
export const spamScore = (text: string): number =>
  (/(https?:\/\/|t\.me\/|www\.)/i.test(text) ? 0.6 : 0) + (/(free money|crypto|airdrop|casino|bonus|earn \$)/i.test(text) ? 0.5 : 0);
const SPAM_THRESHOLD = 1;
/** What other members see: an anonymous admin's message is shown as sent by the group itself. */
export const asSeen = (m: Row): Row => (m.anonymous ? { ...m, from_id: m.peer_id } : m);

export interface SendOpts {
  text?: string; entities?: unknown[]; mediaId?: number; replyTo?: number; quote?: string; randomId?: number;
  silent?: boolean; scheduleDate?: Date; topicId?: number; replyMarkup?: unknown; viaBot?: number;
  fwd?: { peer: number | null; msg: number | null; hidden: boolean }; action?: unknown; auto?: boolean; hold?: boolean;
  /** Set by send for an admin with the ANONYMOUS right: the post is shown as sent by the group, signed with the admin's rank. */
  anonymous?: { rank: string | null };
}

/** Module 3: send, edit, delete, forward, read, react, pin, search, schedule, auto-delete, translate. */
export class MessageService {
  constructor(private readonly ctx: Ctx) {}

  async send(uid: number, peerId: number, o: SendOpts): Promise<Row> {
    return this.ctx.db.tx(async () => {
      const { db, clock } = this.ctx;
      const now = clock.now();
      const peer = await resolvePeer(this.ctx, uid, peerId);
      const text = o.text ?? '';
      const premium = await isPremium(this.ctx, uid);
      let media: Row | undefined;
      if (o.mediaId) {
        media = (await db.one('SELECT * FROM media WHERE id=$1', [o.mediaId])) ?? fail('MEDIA_INVALID');
        if (media.premium && !premium) fail('PREMIUM_ACCOUNT_REQUIRED');
        if (text.length > pick(premium, LIMITS.caption)) fail('MEDIA_CAPTION_TOO_LONG');
      } else {
        if (!text.trim()) fail('MESSAGE_EMPTY');
        if (text.length > LIMITS.text) fail('MESSAGE_TOO_LONG');
      }
      if (o.randomId != null) {
        const dup = await db.one('SELECT * FROM messages WHERE from_id=$1 AND random_id=$2', [uid, o.randomId]);
        if (dup) return dup;
      }
      const a = await this.checkCanSend(uid, peer, media, o, premium);
      // LST anonymous admin: an admin with the ANONYMOUS right posts as the supergroup itself.
      if (peer.kind === 'channel' && peer.row.megagroup && a && a.adminRights & ADMIN.ANONYMOUS) o = { ...o, anonymous: { rank: a.row?.rank ?? null } };
      if (o.scheduleDate) {
        const ahead = secs(o.scheduleDate, now);
        if (ahead < LIMITS.scheduleMinSec || ahead > LIMITS.scheduleMaxDays * 86400) fail('SCHEDULE_DATE_INVALID');
        const n = await db.one('SELECT count(*)::int AS n FROM messages WHERE peer_id=$1 AND NOT published AND NOT deleted', [peer.id]);
        if (n!.n >= LIMITS.scheduledPerPeer) fail('SCHEDULE_TOO_MUCH');
      }
      if (o.replyTo) {
        const orig = (await this.get(peer.id, o.replyTo)) ?? fail('REPLY_MESSAGE_ID_INVALID');
        if (o.quote && !String(orig.text ?? '').includes(o.quote)) fail('QUOTE_TEXT_INVALID');
      }
      const saved = peer.kind === 'private' && peer.row.user_a === peer.row.user_b;
      if (!premium && !saved && o.entities) o = { ...o, entities: o.entities.filter((e) => (e as { type?: string })?.type !== 'custom_emoji') };
      const spam = peer.kind === 'channel' && peer.row.megagroup && peer.row.antispam && !a?.admin && !o.scheduleDate
        && !!a?.row?.joined_at && secs(now, new Date(a.row.joined_at)) < 86400 && spamScore(text) >= SPAM_THRESHOLD;
      if (!spam) return this.insert(peer, uid, o, text);
      // LST AntiSpamService.scan: the message is removed before delivery and logged; an admin can report "not spam".
      const m = await this.insert(peer, uid, { ...o, hold: true }, text);
      await db.all('UPDATE messages SET deleted=true WHERE peer_id=$1 AND id=$2', [peer.id, m.id]);
      await adminLog(this.ctx, peer.id, uid, 'antispam', { msgId: m.id, text });
      return { ...m, deleted: true };
    });
  }

  /** Admin "not spam" report: restores and delivers a message removed by the anti-spam scan. */
  async reportNotSpam(uid: number, peerId: number, msgId: number): Promise<Row> {
    return this.ctx.db.tx(async () => {
      const peer = await resolvePeer(this.ctx, uid, peerId);
      const a = await access(this.ctx, peer, uid);
      if (!(a.adminRights & ADMIN.DELETE)) fail('CHAT_ADMIN_REQUIRED');
      const log = await this.ctx.db.one(`SELECT 1 FROM admin_log WHERE peer_id=$1 AND action='antispam' AND (payload->>'msgId')::int=$2`, [peer.id, msgId]);
      if (!log) fail('MESSAGE_ID_INVALID');
      const m = (await this.ctx.db.one('UPDATE messages SET deleted=false, published=true WHERE peer_id=$1 AND id=$2 RETURNING *', [peer.id, msgId]))!;
      await adminLog(this.ctx, peer.id, uid, 'antispamFalsePositive', { msgId });
      await this.deliver(peer, m);
      return m;
    });
  }

  private async checkCanSend(uid: number, peer: Peer, media: Row | undefined, o: SendOpts, premium: boolean): Promise<Access | undefined> {
    if (peer.kind === 'private') {
      const other = otherUser(peer, uid);
      if (other === uid) return;
      if (await isBlockedBy(this.ctx, other, uid)) fail('USER_IS_BLOCKED');
      if (await isBlockedBy(this.ctx, uid, other)) fail('YOU_BLOCKED_USER');
      if (!premium && !(await canSee(this.ctx, uid, other, 'messages'))) fail('PRIVACY_PREMIUM_REQUIRED');
      return;
    }
    if (peer.kind === 'chat' && peer.row.migrated_to) fail('CHAT_MIGRATED', String(peer.row.migrated_to));
    const a = await access(this.ctx, peer, uid);
    if (!a.member) fail('CHAT_WRITE_FORBIDDEN');
    if (peer.kind === 'channel' && peer.row.broadcast) {
      if (!(a.adminRights & ADMIN.POST)) fail('CHAT_ADMIN_REQUIRED');
      return a;
    }
    if (a.banned & BANNED.SEND) fail('CHAT_WRITE_FORBIDDEN');
    if (media && a.banned & BANNED.SEND_MEDIA) fail('CHAT_SEND_MEDIA_FORBIDDEN');
    if (media?.kind === 'poll' && a.banned & BANNED.SEND_POLLS) fail('CHAT_SEND_POLL_FORBIDDEN');
    if (peer.kind !== 'channel') return a;
    const slow = peer.row.slowmode_seconds;
    if (!a.admin && slow > 0 && a.row?.last_send_at && secs(this.ctx.clock.now(), new Date(a.row.last_send_at)) < slow) fail('SLOWMODE_WAIT');
    if (peer.row.forum) {
      o.topicId ??= 1;
      const t = (await this.ctx.db.one('SELECT * FROM forum_topics WHERE channel_id=$1 AND id=$2', [peer.id, o.topicId])) ?? fail('TOPIC_ID_INVALID');
      if (t.closed && !a.admin) fail('TOPIC_CLOSED');
    }
    return a;
  }

  /** Inserts and (unless scheduled) delivers; no permission checks, so services also use it for service messages. */
  async insert(peer: Peer, uid: number, o: SendOpts, text = o.text ?? ''): Promise<Row> {
    return this.ctx.db.tx(async () => {
      const { db, clock } = this.ctx;
      const now = clock.now();
      const author = peer.kind === 'channel' && peer.row.broadcast && peer.row.signatures ? (await getUser(this.ctx, uid)).first_name : null;
      const m = (await db.one(
        `INSERT INTO messages (peer_id, id, from_id, random_id, text, entities, media_id, action, reply_to_id, quote_text, fwd_from_peer, fwd_from_msg,
           fwd_hidden, via_bot_id, reply_markup, topic_id, silent, schedule_date, published, ttl_period, post_author, anonymous, date)
         VALUES ($1, (SELECT coalesce(max(id),0)+1 FROM messages WHERE peer_id=$1), $2,$3,$4,$5::text::jsonb,$6,$7::text::jsonb,$8,$9,$10,$11,$12,$13,
           $14::text::jsonb,$15,$16,$17,$18,$19,$20,$21,$22) RETURNING *`,
        [peer.id, uid, o.randomId ?? null, text, J(o.entities ?? []), o.mediaId ?? null, o.action ? J(o.action) : null, o.replyTo ?? null,
          o.quote ?? null, o.fwd?.peer ?? null, o.fwd?.msg ?? null, o.fwd?.hidden ?? false, o.viaBot ?? null, o.replyMarkup ? J(o.replyMarkup) : null,
          o.topicId ?? null, !!o.silent, o.scheduleDate ?? null, !o.scheduleDate && !o.hold, peer.ttl, o.anonymous ? o.anonymous.rank : author, !!o.anonymous, now],
      ))!;
      if (peer.kind === 'channel') await db.all('UPDATE participants SET last_send_at=$3 WHERE peer_id=$1 AND user_id=$2', [peer.id, uid, now]);
      if (m.published) await this.deliver(peer, m, !!o.auto);
      return m;
    });
  }

  /** Fan-out: dialog top message and unread counter per member, live update, push unless silent or muted, then hooks (bots, business). */
  async deliver(peer: Peer, m: Row, auto = false): Promise<void> {
    return this.ctx.db.tx(async () => {
      const { db, bus, clock } = this.ctx;
      const ids = await members(this.ctx, peer);
      for (const u of ids) {
        const mine = u === m.from_id;
        // LST FolderService.onIncoming: a new chat from a non-contact is archived and muted; any other incoming message unarchives an unmuted chat.
        let folder = 0;
        let mutedUntil: Date | null = null;
        if (!mine && peer.kind === 'private') {
          const r = await getUser(this.ctx, u);
          if (r.archive_non_contacts && !(await isContact(this.ctx, u, m.from_id))) { folder = 1; mutedUntil = new Date('9999-12-31T00:00:00Z'); }
        }
        const d = (await db.one(
          `INSERT INTO dialogs (user_id, peer_id, folder_id, top_message, last_message_at, unread_count, read_inbox_max_id, muted_until) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
           ON CONFLICT (user_id, peer_id) DO UPDATE SET top_message=EXCLUDED.top_message, last_message_at=EXCLUDED.last_message_at,
             unread_count=dialogs.unread_count+EXCLUDED.unread_count, read_inbox_max_id=greatest(dialogs.read_inbox_max_id, EXCLUDED.read_inbox_max_id),
             folder_id=CASE WHEN $9 AND dialogs.folder_id=1 AND (dialogs.muted_until IS NULL OR dialogs.muted_until <= $10) THEN 0 ELSE dialogs.folder_id END
           RETURNING muted_until`,
          [u, peer.id, folder, m.id, m.date, mine ? 0 : 1, mine ? m.id : 0, mutedUntil, !mine, clock.now()],
        ))!;
        const muted = !!d.muted_until && new Date(d.muted_until) > clock.now();
        bus.publish(u, { type: 'newMessage', peerId: peer.id, message: mine ? m : asSeen(m) }, !mine && !m.silent && !muted);
      }
      if (!auto) for (const h of this.ctx.hooks.onMessage) await h(m, peer, ids);
      // LST linkDiscussion.thread: each channel post is copied into the linked discussion group as the comments root.
      if (peer.kind === 'channel' && peer.row.broadcast && peer.row.linked_chat_id && !m.action && !m.fwd_from_peer) {
        const group = await peerById(this.ctx, Number(peer.row.linked_chat_id));
        if (group) await this.insert(group, m.from_id, { text: m.text, entities: m.entities ?? [], mediaId: m.media_id ?? undefined, fwd: { peer: peer.id, msg: m.id, hidden: false }, auto: true }, m.text);
      }
    });
  }

  async get(peerId: number, id: number): Promise<Row | undefined> {
    return this.ctx.db.one('SELECT * FROM messages WHERE peer_id=$1 AND id=$2 AND NOT deleted', [peerId, id]);
  }

  /** Readable peer: member, or a public (username) channel. */
  async readable(uid: number, peerId: number): Promise<Peer> {
    const peer = await resolvePeer(this.ctx, uid, peerId);
    if (peer.kind === 'private') return peer;
    const a = await access(this.ctx, peer, uid);
    if (a.member) return peer;
    if (peer.kind === 'channel' && (await this.ctx.db.one('SELECT 1 FROM usernames WHERE peer_id=$1 AND active', [peer.id])) && a.role !== 'banned') return peer;
    return fail('CHANNEL_PRIVATE');
  }

  async edit(uid: number, peerId: number, id: number, text: string, entities: unknown[] = []): Promise<Row> {
    const { db, clock } = this.ctx;
    const peer = await resolvePeer(this.ctx, uid, peerId);
    const m = (await this.get(peer.id, id)) ?? fail('MESSAGE_ID_INVALID');
    const a = await access(this.ctx, peer, uid);
    const channelEditor = peer.kind === 'channel' && peer.row.broadcast && !!(a.adminRights & ADMIN.EDIT);
    if (m.from_id !== uid && !channelEditor) fail('MESSAGE_AUTHOR_REQUIRED');
    const saved = peer.kind === 'private' && peer.row.user_a === peer.row.user_b;
    if (!saved && secs(clock.now(), new Date(m.date)) > LIMITS.editWindowSec) fail('MESSAGE_EDIT_TIME_EXPIRED');
    const limit = m.media_id ? pick(await isPremium(this.ctx, uid), LIMITS.caption) : LIMITS.text;
    if (text.length > limit) fail('MESSAGE_TOO_LONG');
    if (!text.trim() && !m.media_id) fail('MESSAGE_EMPTY');
    if (text === m.text) fail('MESSAGE_NOT_MODIFIED');
    const r = (await db.one('UPDATE messages SET text=$3, entities=$4::text::jsonb, edit_date=$5 WHERE peer_id=$1 AND id=$2 RETURNING *', [peer.id, id, text, J(entities), clock.now()]))!;
    for (const u of await members(this.ctx, peer)) this.ctx.bus.publish(u, { type: 'editMessage', peerId: peer.id, message: r });
    return r;
  }

  /** revoke=false hides the messages only for the caller (private chats); groups need authorship or the DELETE right. */
  async delete(uid: number, peerId: number, ids: number[], revoke = true): Promise<number> {
    return this.ctx.db.tx(async () => {
      const { db } = this.ctx;
      const peer = await resolvePeer(this.ctx, uid, peerId);
      const a = await access(this.ctx, peer, uid);
      if (!a.member) fail('CHANNEL_PRIVATE');
      let n = 0;
      for (const id of ids) {
        const m = await this.get(peer.id, id);
        if (!m) continue;
        if (peer.kind === 'private' && !revoke) {
          await db.all('UPDATE messages SET hidden_for=array_append(hidden_for, $3::bigint) WHERE peer_id=$1 AND id=$2', [peer.id, id, uid]);
        } else {
          if (peer.kind !== 'private' && m.from_id !== uid && !(a.adminRights & ADMIN.DELETE)) fail('MESSAGE_DELETE_FORBIDDEN');
          await db.all('UPDATE messages SET deleted=true WHERE peer_id=$1 AND id=$2', [peer.id, id]);
        }
        n++;
      }
      const to = peer.kind === 'private' && !revoke ? [uid] : await members(this.ctx, peer);
      for (const u of to) this.ctx.bus.publish(u, { type: 'deleteMessages', peerId: peer.id, ids });
      return n;
    });
  }

  /** Forward: blocked by noforwards; author link hidden when hideAuthor or the author's 'forwards' privacy forbids it. */
  async forward(uid: number, fromPeerId: number, ids: number[], toPeerId: number, opts: { hideAuthor?: boolean; silent?: boolean } = {}): Promise<Row[]> {
    return this.ctx.db.tx(async () => {
      const src = await this.readable(uid, fromPeerId);
      if (src.kind === 'channel' && src.row.noforwards) fail('CHAT_FORWARDS_RESTRICTED');
      const out: Row[] = [];
      for (const id of ids) {
        const m = (await this.get(src.id, id)) ?? fail('MESSAGE_ID_INVALID');
        if (m.action) fail('MESSAGE_ID_INVALID');
        const originPeer = m.fwd_from_peer ?? (src.kind === 'channel' && src.row.broadcast ? src.id : m.from_id);
        const originMsg = m.fwd_from_msg ?? m.id;
        const hidden = !opts.hideAuthor && !(await canSee(this.ctx, uid, m.from_id, 'forwards'));
        const fwd = opts.hideAuthor ? undefined : { peer: hidden ? null : originPeer, msg: hidden ? null : originMsg, hidden };
        out.push(await this.send(uid, toPeerId, { text: m.text, entities: m.entities, mediaId: m.media_id ?? undefined, silent: opts.silent, fwd }));
        await this.ctx.db.all('UPDATE messages SET forwards=forwards+1 WHERE peer_id=$1 AND id=$2', [src.id, id]);
      }
      return out;
    });
  }

  async history(uid: number, peerId: number, o: { limit?: number; offsetId?: number } = {}): Promise<Row[]> {
    const { db, clock } = this.ctx;
    const peer = await this.readable(uid, peerId);
    const rows = await db.all(
      `SELECT * FROM messages WHERE peer_id=$1 AND published AND NOT deleted AND NOT ($2::bigint = ANY(hidden_for))
         AND (ttl_period=0 OR date + ttl_period * interval '1 second' > $3) AND ($4::int IS NULL OR id < $4)
       ORDER BY id DESC LIMIT $5`,
      [peer.id, uid, clock.now(), o.offsetId ?? null, Math.min(o.limit ?? 50, 100)],
    );
    if (peer.kind === 'channel' && peer.row.broadcast && rows.length) {
      await db.all('UPDATE messages SET views=views+1 WHERE peer_id=$1 AND id = ANY($2::text::int[])', [peer.id, `{${rows.map((r) => r.id).join(',')}}`]);
    }
    return rows.map((r) => (r.from_id === uid ? r : asSeen(r)));
  }

  async readHistory(uid: number, peerId: number, maxId: number): Promise<void> {
    const { db, bus } = this.ctx;
    const peer = await resolvePeer(this.ctx, uid, peerId);
    await db.all(
      `UPDATE dialogs SET read_inbox_max_id=greatest(read_inbox_max_id,$3),
         unread_count=(SELECT count(*)::int FROM messages WHERE peer_id=$2 AND id>greatest(dialogs.read_inbox_max_id,$3) AND from_id<>$1 AND NOT deleted AND published)
       WHERE user_id=$1 AND peer_id=$2`,
      [uid, peer.id, maxId],
    );
    if (peer.kind === 'channel' && peer.row.broadcast) return;
    const senders = await db.all('SELECT DISTINCT from_id FROM messages WHERE peer_id=$1 AND id<=$2 AND from_id<>$3', [peer.id, maxId, uid]);
    for (const s of senders) {
      await db.all('UPDATE dialogs SET read_outbox_max_id=greatest(read_outbox_max_id,$3) WHERE user_id=$1 AND peer_id=$2', [s.from_id, peer.id, maxId]);
      bus.publish(s.from_id, { type: 'readOutbox', peerId: peer.id, maxId, by: uid });
    }
  }

  /**
   * LST react: free users keep 1 reaction per message, Premium 3; when the limit is reached the oldest is removed.
   * Custom-emoji reactions ("custom:<id>") need Premium; channels may restrict the allowed set.
   * add=false replaces the caller's reactions with the given list (the earliest entries are dropped past the limit).
   */
  async react(uid: number, peerId: number, msgId: number, reactions: string[], add = false): Promise<Row[]> {
    const { db, clock, bus } = this.ctx;
    const peer = await this.readable(uid, peerId);
    const m = (await this.get(peer.id, msgId)) ?? fail('MESSAGE_ID_INVALID');
    const premium = await isPremium(this.ctx, uid);
    const allowed: string[] | null = peer.kind === 'channel' ? peer.row.available_reactions : null;
    if (allowed && reactions.some((r) => !allowed.includes(r))) fail('REACTION_INVALID');
    if (!premium && reactions.some((r) => r.startsWith('custom:'))) fail('PREMIUM_ACCOUNT_REQUIRED');
    const limit = pick(premium, LIMITS.reactions);
    if (!add) await db.all('DELETE FROM reactions WHERE peer_id=$1 AND msg_id=$2 AND user_id=$3 AND stars=0', [peer.id, msgId, uid]);
    for (const [i, r] of reactions.entries()) {
      const mine = await db.all('SELECT reaction FROM reactions WHERE peer_id=$1 AND msg_id=$2 AND user_id=$3 AND stars=0 ORDER BY created_at, reaction', [peer.id, msgId, uid]);
      if (mine.some((x) => x.reaction === r)) continue;
      if (mine.length >= limit) await db.all('DELETE FROM reactions WHERE peer_id=$1 AND msg_id=$2 AND user_id=$3 AND reaction=$4', [peer.id, msgId, uid, mine[0].reaction]);
      await db.all('INSERT INTO reactions VALUES ($1,$2,$3,$4,0,$5) ON CONFLICT DO NOTHING', [peer.id, msgId, uid, r, new Date(+clock.now() + i)]);
    }
    const all = await this.reactions(peer.id, msgId);
    if (m.from_id !== uid) bus.publish(m.from_id, { type: 'messageReactions', peerId: peer.id, msgId, reactions: all });
    return all;
  }

  async reactions(peerId: number, msgId: number): Promise<Row[]> {
    return this.ctx.db.all('SELECT reaction, count(*)::int AS count, sum(stars)::int AS stars FROM reactions WHERE peer_id=$1 AND msg_id=$2 GROUP BY reaction ORDER BY reaction', [peerId, msgId]);
  }

  async pin(uid: number, peerId: number, msgId: number, pinned = true): Promise<void> {
    const peer = await resolvePeer(this.ctx, uid, peerId);
    if (peer.kind !== 'private') {
      const a = await access(this.ctx, peer, uid);
      const broadcast = peer.kind === 'channel' && peer.row.broadcast;
      const ok = a.adminRights & ADMIN.PIN || (!broadcast && a.member && !(a.banned & BANNED.PIN));
      if (!ok) fail('CHAT_ADMIN_REQUIRED');
    }
    (await this.get(peer.id, msgId)) ?? fail('MESSAGE_ID_INVALID');
    await this.ctx.db.all('UPDATE messages SET pinned=$3 WHERE peer_id=$1 AND id=$2', [peer.id, msgId, pinned]);
    for (const u of await members(this.ctx, peer)) this.ctx.bus.publish(u, { type: 'pinnedMessages', peerId: peer.id, msgId, pinned });
  }

  /** LST tagSaved: a reaction on a Saved Messages entry is a tag; the tag title (max 12 chars) is stored per user. */
  async tagSaved(uid: number, msgId: number, tag: string, title?: string): Promise<void> {
    const saved = await resolvePeer(this.ctx, uid, uid);
    (await this.get(saved.id, msgId)) ?? fail('MESSAGE_ID_INVALID');
    if (title && title.length > 12) fail('TITLE_INVALID');
    await this.ctx.db.all('INSERT INTO reactions VALUES ($1,$2,$3,$4,0,$5) ON CONFLICT DO NOTHING', [saved.id, msgId, uid, tag, this.ctx.clock.now()]);
    await this.ctx.db.all('INSERT INTO saved_tags (user_id, reaction, title) VALUES ($1,$2,$3) ON CONFLICT (user_id, reaction) DO UPDATE SET title=coalesce($3, saved_tags.title)', [uid, tag, title ?? null]);
  }

  async savedByTag(uid: number, tag: string): Promise<Row[]> {
    const saved = await resolvePeer(this.ctx, uid, uid);
    return this.ctx.db.all('SELECT m.* FROM messages m JOIN reactions r ON r.peer_id=m.peer_id AND r.msg_id=m.id WHERE m.peer_id=$1 AND r.user_id=$2 AND r.reaction=$3 AND NOT m.deleted ORDER BY m.id DESC', [saved.id, uid, tag]);
  }

  /** LST setTyping: "typing..." for 6 s to the other members; nothing for broadcast channels. */
  async setTyping(uid: number, peerId: number, action = 'typing'): Promise<{ expiresAt: Date | null }> {
    const peer = await resolvePeer(this.ctx, uid, peerId);
    if (peer.kind === 'channel' && peer.row.broadcast) return { expiresAt: null };
    if (!(await access(this.ctx, peer, uid)).member) fail('CHAT_WRITE_FORBIDDEN');
    const expiresAt = new Date(+this.ctx.clock.now() + LIMITS.typingSec * 1000);
    for (const u of await members(this.ctx, peer)) if (u !== uid) this.ctx.bus.publish(u, { type: 'userTyping', peerId: peer.id, userId: uid, action, expiresAt });
    return { expiresAt };
  }

  /** LST FolderService.global: messages in the user's chats, plus public chats and contacts matching the query. */
  async searchGlobal(uid: number, q: string): Promise<{ messages: Row[]; publicChats: Row[]; contacts: Row[] }> {
    const { db } = this.ctx;
    if (!q.trim()) fail('SEARCH_QUERY_EMPTY');
    const messages = await db.all(
      `SELECT m.* FROM messages m JOIN dialogs d ON d.peer_id=m.peer_id AND d.user_id=$1
       WHERE m.published AND NOT m.deleted AND NOT ($1::bigint = ANY(m.hidden_for)) AND m.text ILIKE '%' || $2 || '%' ORDER BY m.date DESC LIMIT 100`, [uid, q]);
    const publicChats = await db.all(
      `SELECT c.id, c.title, c.broadcast, u.username FROM channels c JOIN usernames u ON u.peer_id=c.id AND u.active
       WHERE c.title ILIKE '%' || $1 || '%' OR u.username ILIKE '%' || $1 || '%' LIMIT 20`, [q]);
    const contacts = await db.all(
      `SELECT u.id, u.first_name, u.last_name FROM contacts c JOIN users u ON u.id=c.contact_id
       WHERE c.user_id=$1 AND (u.first_name || ' ' || coalesce(u.last_name,'')) ILIKE '%' || $2 || '%' LIMIT 20`, [uid, q]);
    return { messages, publicChats, contacts };
  }

  async search(uid: number, peerId: number, q: string): Promise<Row[]> {
    const peer = await this.readable(uid, peerId);
    return this.ctx.db.all(
      `SELECT * FROM messages WHERE peer_id=$1 AND published AND NOT deleted AND NOT ($2::bigint = ANY(hidden_for)) AND text ILIKE '%' || $3 || '%' ORDER BY id DESC LIMIT 100`,
      [peer.id, uid, q],
    );
  }

  /** Auto-delete timer: 0, 1 day, 1 week or 1 month; groups and channels need CHANGE_INFO. */
  async setHistoryTtl(uid: number, peerId: number, seconds: number): Promise<void> {
    if (!(LIMITS.historyTtl as readonly number[]).includes(seconds)) fail('TTL_PERIOD_INVALID');
    const peer = await resolvePeer(this.ctx, uid, peerId);
    if (peer.kind !== 'private') {
      const a = await access(this.ctx, peer, uid);
      if (!(a.adminRights & ADMIN.CHANGE_INFO)) fail('CHAT_ADMIN_REQUIRED');
    }
    const table = { private: 'private_chats', chat: 'chats', channel: 'channels' }[peer.kind];
    await this.ctx.db.all(`UPDATE ${table} SET ttl_period=$2 WHERE id=$1`, [peer.id, seconds]);
    await this.insert({ ...peer, ttl: 0 }, uid, { action: { type: 'setHistoryTtl', period: seconds }, auto: true }, '');
  }

  /** LST translate: one message for everyone; several messages (whole chat) need Premium. Originals are kept. */
  async translate(uid: number, peerId: number, msgIds: number | number[], lang: string): Promise<string | string[]> {
    const peer = await this.readable(uid, peerId);
    const ids = Array.isArray(msgIds) ? msgIds : [msgIds];
    if (ids.length > 1 && !(await isPremium(this.ctx, uid))) fail('PREMIUM_ACCOUNT_REQUIRED');
    const out: string[] = [];
    for (const id of ids) out.push(await this.ctx.gw.translator.translate(((await this.get(peer.id, id)) ?? fail('MESSAGE_ID_INVALID')).text, lang));
    return Array.isArray(msgIds) ? out : out[0];
  }

  async scheduled(uid: number, peerId: number): Promise<Row[]> {
    const peer = await resolvePeer(this.ctx, uid, peerId);
    return this.ctx.db.all('SELECT * FROM messages WHERE peer_id=$1 AND from_id=$2 AND NOT published AND NOT deleted ORDER BY schedule_date', [peer.id, uid]);
  }

  /** Job: publish scheduled messages that are due. */
  async publishDue(): Promise<number> {
    const { db, clock } = this.ctx;
    const due = await db.all('UPDATE messages SET published=true, date=$1 WHERE NOT published AND NOT deleted AND schedule_date <= $1 RETURNING *', [clock.now()]);
    for (const m of due) {
      const peer = await peerById(this.ctx, m.peer_id);
      if (peer) await this.deliver(peer, m);
    }
    return due.length;
  }

  /** Job: delete messages whose auto-delete period has passed. */
  async purgeExpired(): Promise<number> {
    const rows = await this.ctx.db.all(
      `UPDATE messages SET deleted=true WHERE NOT deleted AND ttl_period > 0 AND date + ttl_period * interval '1 second' <= $1 RETURNING peer_id, id`,
      [this.ctx.clock.now()],
    );
    return rows.length;
  }
}
