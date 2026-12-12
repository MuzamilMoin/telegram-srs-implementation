import { randomBytes } from 'node:crypto';
import { fail } from '../domain/errors.js';
import { ADMIN, BANNED, LIMITS, pick } from '../domain/rules.js';
import type { Row } from '../infra/db.js';
import { type Ctx, type Peer, access, adminLog, canSee, getUser, isPremium, members, peerById, requireRight, resolvePeer, secs } from './context.js';
import type { MessageService } from './messages.js';

const ACTIVE = `('creator','admin','member','restricted')`;

/** Module 4: basic groups, supergroups, channels, forums, invite links, join requests, admin rights, restrictions. */
export class GroupService {
  constructor(private readonly ctx: Ctx, private readonly msgs: MessageService) {}

  private async group(uid: number, peerId: number): Promise<Peer> {
    const p = await resolvePeer(this.ctx, uid, peerId);
    if (p.kind === 'private') fail('PEER_ID_INVALID');
    return p;
  }

  private async channel(uid: number, peerId: number, megagroupOnly = false): Promise<Peer> {
    const p = await this.group(uid, peerId);
    if (p.kind !== 'channel' || (megagroupOnly && !p.row.megagroup)) fail('CHANNEL_INVALID');
    return p;
  }

  private async recount(peer: Peer): Promise<void> {
    const table = peer.kind === 'chat' ? 'chats' : 'channels';
    await this.ctx.db.all(`UPDATE ${table} SET participants_count=(SELECT count(*) FROM participants WHERE peer_id=$1 AND role IN ${ACTIVE}) WHERE id=$1`, [peer.id]);
  }

  private async addP(peer: Peer, userId: number, role = 'member', link: string | null = null): Promise<void> {
    const { db, clock } = this.ctx;
    await db.all(
      `INSERT INTO participants (peer_id, user_id, role, joined_at, invite_link) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (peer_id, user_id) DO UPDATE SET role=$3, admin_rights=0, banned_rights=0, banned_until=NULL, joined_at=$4, invite_link=$5`,
      [peer.id, userId, role, clock.now(), link],
    );
    await this.recount(peer);
    const top = await db.one('SELECT coalesce(max(id),0)::int AS id FROM messages WHERE peer_id=$1', [peer.id]);
    await db.all('INSERT INTO dialogs (user_id, peer_id, top_message, read_inbox_max_id, last_message_at) VALUES ($1,$2,$3,$3,$4) ON CONFLICT DO NOTHING', [userId, peer.id, top!.id, clock.now()]);
    this.ctx.bus.publish(userId, { type: 'channelParticipant', peerId: peer.id, role });
  }

  /** Channels and supergroups a user is in: 500 free, 1000 Premium. */
  private async checkJoinLimit(userId: number): Promise<void> {
    const n = await this.ctx.db.one(`SELECT count(*)::int AS n FROM participants p JOIN channels c ON c.id=p.peer_id WHERE p.user_id=$1 AND p.role IN ${ACTIVE}`, [userId]);
    if (n!.n >= pick(await isPremium(this.ctx, userId), LIMITS.channels)) fail('CHANNELS_TOO_MUCH');
  }

  async createGroup(uid: number, title: string, userIds: number[]): Promise<{ chat: Row; notInvited: number[] }> {
    return this.ctx.db.tx(async () => {
      const ids = [...new Set(userIds.filter((x) => x !== uid))];
      if (ids.length + 1 > LIMITS.basicGroup) fail('USERS_TOO_MUCH');
      const creator = await getUser(this.ctx, uid);
      const c = (await this.ctx.db.one('INSERT INTO chats (title, creator_id, ttl_period, created_at) VALUES ($1,$2,$3,$4) RETURNING *', [title, uid, creator.default_history_ttl, this.ctx.clock.now()]))!;
      const peer: Peer = { kind: 'chat', id: c.id, ttl: c.ttl_period, row: c };
      await this.addP(peer, uid, 'creator');
      const notInvited: number[] = [];
      for (const id of ids) {
        await getUser(this.ctx, id);
        if (!(await canSee(this.ctx, uid, id, 'chat_invite'))) notInvited.push(id);
        else await this.addP(peer, id);
      }
      await this.msgs.insert(peer, uid, { action: { type: 'chatCreate', title }, auto: true }, '');
      return { chat: c, notInvited };
    });
  }

  async createChannel(uid: number, o: { title: string; about?: string; megagroup?: boolean; forum?: boolean }): Promise<Row> {
    return this.ctx.db.tx(async () => {
      await this.checkJoinLimit(uid);
      const creator = await getUser(this.ctx, uid);
      const mega = !!o.megagroup;
      const c = (await this.ctx.db.one(
        'INSERT INTO channels (title, about, creator_id, broadcast, megagroup, forum, ttl_period, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *',
        [o.title, o.about ?? null, uid, !mega, mega, !!o.forum, creator.default_history_ttl, this.ctx.clock.now()],
      ))!;
      const peer: Peer = { kind: 'channel', id: c.id, ttl: c.ttl_period, row: c };
      await this.addP(peer, uid, 'creator');
      if (c.forum) await this.ctx.db.all(`INSERT INTO forum_topics (channel_id, id, title) VALUES ($1, 1, 'General')`, [c.id]);
      await this.msgs.insert(peer, uid, { action: { type: 'channelCreate', title: o.title }, auto: true }, '');
      return c;
    });
  }

  async addMember(actor: number, peerId: number, userId: number): Promise<void> {
    return this.ctx.db.tx(async () => {
      const peer = await this.group(actor, peerId);
      const a = await access(this.ctx, peer, actor);
      if (!a.member) fail('CHAT_ADMIN_REQUIRED');
      const broadcast = peer.kind === 'channel' && peer.row.broadcast;
      if ((broadcast || a.banned & BANNED.INVITE) && !(a.adminRights & ADMIN.INVITE)) fail('CHAT_ADMIN_REQUIRED');
      await getUser(this.ctx, userId);
      if (!(await canSee(this.ctx, actor, userId, 'chat_invite'))) fail('USER_PRIVACY_RESTRICTED');
      const t = await access(this.ctx, peer, userId);
      if (t.member) fail('USER_ALREADY_PARTICIPANT');
      if (t.role === 'banned' && !(a.adminRights & ADMIN.BAN)) fail('USER_KICKED');
      if (peer.kind === 'chat' && peer.row.participants_count >= LIMITS.basicGroup) fail('USERS_TOO_MUCH', 'migrate to a supergroup');
      if (peer.kind === 'channel' && peer.row.megagroup && peer.row.participants_count >= LIMITS.supergroup) fail('USERS_TOO_MUCH');
      if (peer.kind === 'channel') await this.checkJoinLimit(userId);
      await this.addP(peer, userId);
      if (!broadcast) await this.msgs.insert(peer, actor, { action: { type: 'chatAddUser', userId }, auto: true }, '');
    });
  }

  /** Basic group to supergroup: keeps members and roles; the old chat points to the new one. */
  async migrate(actor: number, chatId: number): Promise<Row> {
    return this.ctx.db.tx(async () => {
      const { db } = this.ctx;
      const peer = await this.group(actor, chatId);
      if (peer.kind !== 'chat') fail('CHAT_INVALID');
      if (!(await access(this.ctx, peer, actor)).creator) fail('CHAT_ADMIN_REQUIRED');
      const c = (await db.one(
        'INSERT INTO channels (title, creator_id, broadcast, megagroup, ttl_period, created_at) VALUES ($1,$2,false,true,$3,$4) RETURNING *',
        [peer.row.title, actor, peer.row.ttl_period, this.ctx.clock.now()],
      ))!;
      await db.all(
        `INSERT INTO participants (peer_id, user_id, role, admin_rights, banned_rights, banned_until, promoted_by, rank, joined_at)
         SELECT $2, user_id, role, CASE WHEN role='admin' THEN ${ADMIN.ALL & ~ADMIN.ADD_ADMINS} ELSE admin_rights END, banned_rights, banned_until, promoted_by, rank, joined_at
         FROM participants WHERE peer_id=$1`,
        [chatId, c.id],
      );
      const np: Peer = { kind: 'channel', id: c.id, ttl: c.ttl_period, row: c };
      await this.recount(np);
      await db.all('UPDATE chats SET migrated_to=$2 WHERE id=$1', [chatId, c.id]);
      await db.all('INSERT INTO dialogs (user_id, peer_id) SELECT user_id, $2 FROM participants WHERE peer_id=$1 ON CONFLICT DO NOTHING', [chatId, c.id]);
      await this.msgs.insert(peer, actor, { action: { type: 'migrateTo', channelId: c.id }, auto: true }, '');
      await this.msgs.insert(np, actor, { action: { type: 'migrateFrom', chatId }, auto: true }, '');
      return (await db.one('SELECT * FROM channels WHERE id=$1', [c.id]))!;
    });
  }

  /** Join by public username or invite link; links can expire, run out of uses, or require admin approval. */
  async join(uid: number, by: { username?: string; link?: string }): Promise<{ joined?: true; requested?: true; peerId: number }> {
    return this.ctx.db.tx(async () => {
      const { db, clock } = this.ctx;
      let peer: Peer | undefined;
      let link: Row | undefined;
      if (by.username) {
        const u = (await db.one('SELECT peer_id FROM usernames WHERE username=$1 AND active', [by.username.toLowerCase()])) ?? fail('USERNAME_NOT_OCCUPIED');
        peer = await peerById(this.ctx, u.peer_id);
        if (!peer || peer.kind !== 'channel') fail('CHANNEL_INVALID');
      } else {
        link = await db.one('SELECT * FROM invite_links WHERE link=$1', [by.link ?? '']);
        const now = clock.now();
        if (!link || link.revoked || (link.expire_at && new Date(link.expire_at) <= now) || (link.usage_limit && link.usage >= link.usage_limit)) fail('INVITE_HASH_EXPIRED');
        peer = await peerById(this.ctx, link!.peer_id);
      }
      const p = peer!;
      const a = await access(this.ctx, p, uid);
      if (a.member) fail('USER_ALREADY_PARTICIPANT');
      if (a.role === 'banned') fail('USER_BANNED_IN_CHANNEL');
      if (link?.request_needed) {
        await db.all('INSERT INTO join_requests VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [p.id, uid, link.link, clock.now()]);
        const admins = await db.all(`SELECT user_id FROM participants WHERE peer_id=$1 AND role IN ('creator','admin')`, [p.id]);
        for (const ad of admins) this.ctx.bus.publish(ad.user_id, { type: 'pendingJoinRequest', peerId: p.id, userId: uid }, true);
        return { requested: true, peerId: p.id };
      }
      if (p.kind === 'chat' && p.row.participants_count >= LIMITS.basicGroup) fail('USERS_TOO_MUCH');
      if (p.kind === 'channel') {
        if (p.row.megagroup && p.row.participants_count >= LIMITS.supergroup) fail('USERS_TOO_MUCH');
        await this.checkJoinLimit(uid);
      }
      await this.addP(p, uid, 'member', link?.link ?? null);
      if (link) await db.all('UPDATE invite_links SET usage=usage+1 WHERE link=$1', [link.link]);
      return { joined: true, peerId: p.id };
    });
  }

  async leave(uid: number, peerId: number): Promise<void> {
    const peer = await this.group(uid, peerId);
    const a = await access(this.ctx, peer, uid);
    if (!a.member) fail('USER_NOT_PARTICIPANT');
    await this.ctx.db.all(`UPDATE participants SET role='left', admin_rights=0 WHERE peer_id=$1 AND user_id=$2`, [peer.id, uid]);
    await this.recount(peer);
  }

  async exportInvite(actor: number, peerId: number, o: { title?: string; expireAt?: Date; usageLimit?: number; requestNeeded?: boolean } = {}): Promise<Row> {
    const peer = await this.group(actor, peerId);
    await requireRight(this.ctx, peer, actor, ADMIN.INVITE);
    if (o.expireAt && o.expireAt <= this.ctx.clock.now()) fail('EXPIRE_DATE_INVALID');
    const link = randomBytes(12).toString('base64url');
    return (await this.ctx.db.one(
      'INSERT INTO invite_links (link, peer_id, admin_id, title, expire_at, usage_limit, request_needed) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *',
      [link, peer.id, actor, o.title ?? null, o.expireAt ?? null, o.usageLimit ?? null, !!o.requestNeeded],
    ))!;
  }

  async revokeInvite(actor: number, peerId: number, link: string): Promise<void> {
    const peer = await this.group(actor, peerId);
    await requireRight(this.ctx, peer, actor, ADMIN.INVITE);
    await this.ctx.db.all('UPDATE invite_links SET revoked=true WHERE link=$1 AND peer_id=$2', [link, peer.id]);
  }

  async decideJoinRequest(actor: number, peerId: number, userId: number, approve: boolean): Promise<void> {
    return this.ctx.db.tx(async () => {
      const { db } = this.ctx;
      const peer = await this.group(actor, peerId);
      await requireRight(this.ctx, peer, actor, ADMIN.INVITE);
      const r = (await db.one('DELETE FROM join_requests WHERE peer_id=$1 AND user_id=$2 RETURNING *', [peer.id, userId])) ?? fail('HIDE_REQUESTER_MISSING');
      if (approve) {
        if (peer.kind === 'channel') await this.checkJoinLimit(userId);
        await this.addP(peer, userId, 'member', r.link);
        if (r.link) await db.all('UPDATE invite_links SET usage=usage+1 WHERE link=$1', [r.link]);
      }
      this.ctx.bus.publish(userId, { type: 'joinRequestDecided', peerId: peer.id, approved: approve });
    });
  }

  async joinRequests(actor: number, peerId: number): Promise<Row[]> {
    const peer = await this.group(actor, peerId);
    await requireRight(this.ctx, peer, actor, ADMIN.INVITE);
    return this.ctx.db.all('SELECT * FROM join_requests WHERE peer_id=$1 ORDER BY requested_at', [peer.id]);
  }

  /** Promote/demote. Non-creators need ADD_ADMINS, may grant only rights they hold, and may edit only admins they promoted. */
  async editAdmin(actor: number, peerId: number, userId: number, rights: number, rank?: string): Promise<void> {
    const peer = await this.group(actor, peerId);
    const a = await requireRight(this.ctx, peer, actor, ADMIN.ADD_ADMINS);
    if (!a.creator && rights & ~a.adminRights) fail('RIGHT_FORBIDDEN');
    const t = await access(this.ctx, peer, userId);
    if (!t.member) fail('USER_NOT_PARTICIPANT');
    if (t.creator) fail('USER_CREATOR');
    if (!a.creator && t.role === 'admin' && t.row?.promoted_by !== actor) fail('CHAT_ADMIN_REQUIRED');
    if (rank && rank.length > 16) fail('ADMIN_RANK_INVALID');
    await this.ctx.db.all(
      `UPDATE participants SET role=$3, admin_rights=$4, promoted_by=$5, rank=$6, banned_rights=0, banned_until=NULL WHERE peer_id=$1 AND user_id=$2`,
      [peer.id, userId, rights ? 'admin' : 'member', rights, rights ? actor : null, rights ? rank ?? null : null],
    );
    await adminLog(this.ctx, peer.id, actor, rights ? 'promote' : 'demote', { userId, rights });
  }

  /** Restrict or ban; VIEW bit = kick. untilDate under 30 s or over 366 days means forever. rights 0 lifts it. */
  async editBanned(actor: number, peerId: number, userId: number, rights: number, untilDate?: Date): Promise<void> {
    const { db, clock } = this.ctx;
    const peer = await this.group(actor, peerId);
    const a = await requireRight(this.ctx, peer, actor, ADMIN.BAN);
    const t = await access(this.ctx, peer, userId);
    if (t.creator) fail('USER_ADMIN_INVALID');
    if (t.role === 'admin' && !a.creator && t.row?.promoted_by !== actor) fail('USER_ADMIN_INVALID');
    const now = clock.now();
    const d = untilDate ? secs(untilDate, now) : 0;
    const until = !untilDate || d < LIMITS.restrictMinSec || d > LIMITS.restrictMaxDays * 86400 ? null : untilDate;
    const role = rights === 0 ? (t.role === 'banned' || !t.member ? 'left' : 'member') : rights & BANNED.VIEW ? 'banned' : 'restricted';
    await db.all(
      `INSERT INTO participants (peer_id, user_id, role, banned_rights, banned_until, joined_at) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (peer_id, user_id) DO UPDATE SET role=$3, banned_rights=$4, banned_until=$5, admin_rights=0, promoted_by=NULL, rank=NULL`,
      [peer.id, userId, role, rights, until, now],
    );
    await this.recount(peer);
    if (role === 'banned') this.ctx.bus.publish(userId, { type: 'channelParticipant', peerId: peer.id, role: 'banned' });
    await adminLog(this.ctx, peer.id, actor, rights ? 'restrict' : 'unrestrict', { userId, rights, until });
  }

  async setDefaultRights(actor: number, peerId: number, rights: number): Promise<void> {
    const peer = await this.group(actor, peerId);
    await requireRight(this.ctx, peer, actor, ADMIN.BAN);
    await this.ctx.db.all(`UPDATE ${peer.kind === 'chat' ? 'chats' : 'channels'} SET default_banned_rights=$2 WHERE id=$1`, [peer.id, rights]);
    await adminLog(this.ctx, peer.id, actor, 'defaultRights', { rights });
  }

  async editInfo(actor: number, peerId: number, o: { title?: string; about?: string }): Promise<void> {
    const peer = await this.group(actor, peerId);
    const a = await access(this.ctx, peer, actor);
    if (!(a.adminRights & ADMIN.CHANGE_INFO) && !(peer.kind === 'chat' && a.member && !(a.banned & BANNED.CHANGE_INFO))) fail('CHAT_ADMIN_REQUIRED');
    if (peer.kind === 'chat') await this.ctx.db.all('UPDATE chats SET title=coalesce($2,title) WHERE id=$1', [peer.id, o.title ?? null]);
    else await this.ctx.db.all('UPDATE channels SET title=coalesce($2,title), about=coalesce($3,about) WHERE id=$1', [peer.id, o.title ?? null, o.about ?? null]);
    await adminLog(this.ctx, peer.id, actor, 'editInfo', o);
  }

  /** Slow mode applies to supergroups only; allowed values are enforced by the schema CHECK. */
  async setSlowMode(actor: number, chId: number, seconds: number): Promise<void> {
    const peer = await this.channel(actor, chId, true);
    await requireRight(this.ctx, peer, actor, ADMIN.BAN);
    await this.ctx.db.all('UPDATE channels SET slowmode_seconds=$2 WHERE id=$1', [peer.id, seconds]);
    await adminLog(this.ctx, peer.id, actor, 'slowmode', { seconds });
  }

  /** Channel flags: signatures, noforwards (protected content), antispam. */
  async setFlag(actor: number, chId: number, flag: 'signatures' | 'noforwards' | 'antispam', on: boolean): Promise<void> {
    const peer = await this.channel(actor, chId);
    await requireRight(this.ctx, peer, actor, ADMIN.CHANGE_INFO);
    if (flag === 'antispam' && on) {
      if (!peer.row.megagroup) fail('CHANNEL_INVALID');
      if (peer.row.participants_count < LIMITS.antispamMin) fail('PARTICIPANTS_TOO_FEW');
    }
    await this.ctx.db.all(`UPDATE channels SET ${flag}=$2 WHERE id=$1`, [peer.id, on]);
    await adminLog(this.ctx, peer.id, actor, flag, { on });
  }

  async setAvailableReactions(actor: number, chId: number, reactions: string[] | null): Promise<void> {
    const peer = await this.channel(actor, chId);
    await requireRight(this.ctx, peer, actor, ADMIN.CHANGE_INFO);
    await this.ctx.db.all('UPDATE channels SET available_reactions=$2::text::text[] WHERE id=$1', [peer.id, reactions ? `{${reactions.map((r) => `"${r}"`).join(',')}}` : null]);
  }

  /** Forum mode (topics) is for supergroups only; the CHECK constraint rejects forum broadcast channels. */
  async toggleForum(actor: number, chId: number, on: boolean): Promise<void> {
    const peer = await this.channel(actor, chId);
    await requireRight(this.ctx, peer, actor, ADMIN.CHANGE_INFO);
    await this.ctx.db.all('UPDATE channels SET forum=$2 WHERE id=$1', [peer.id, on]);
    if (on) await this.ctx.db.all(`INSERT INTO forum_topics (channel_id, id, title) VALUES ($1, 1, 'General') ON CONFLICT DO NOTHING`, [peer.id]);
  }

  async createTopic(actor: number, chId: number, title: string, iconEmojiId?: number): Promise<Row> {
    const peer = await this.channel(actor, chId, true);
    if (!peer.row.forum) fail('CHANNEL_FORUM_MISSING');
    await requireRight(this.ctx, peer, actor, ADMIN.MANAGE_TOPICS);
    if (!title.trim() || title.length > 128) fail('TOPIC_TITLE_INVALID');
    const t = (await this.ctx.db.one(
      'INSERT INTO forum_topics (channel_id, id, title, icon_emoji_id) VALUES ($1, (SELECT coalesce(max(id),0)+1 FROM forum_topics WHERE channel_id=$1), $2, $3) RETURNING *',
      [peer.id, title, iconEmojiId ?? null],
    ))!;
    await this.msgs.insert(peer, actor, { action: { type: 'topicCreate', title }, topicId: t.id, auto: true }, '');
    return t;
  }

  async setTopicClosed(actor: number, chId: number, topicId: number, closed: boolean): Promise<void> {
    const peer = await this.channel(actor, chId, true);
    await requireRight(this.ctx, peer, actor, ADMIN.MANAGE_TOPICS);
    const r = await this.ctx.db.all('UPDATE forum_topics SET closed=$3 WHERE channel_id=$1 AND id=$2 RETURNING id', [peer.id, topicId, closed]);
    if (!r.length) fail('TOPIC_ID_INVALID');
  }

  /** Discussion group: a supergroup linked to a broadcast channel; both sides need CHANGE_INFO. */
  async linkDiscussion(actor: number, broadcastId: number, groupId: number | null): Promise<void> {
    const ch = await this.channel(actor, broadcastId);
    if (!ch.row.broadcast) fail('BROADCAST_ID_INVALID');
    await requireRight(this.ctx, ch, actor, ADMIN.CHANGE_INFO);
    if (ch.row.linked_chat_id) await this.ctx.db.all('UPDATE channels SET linked_chat_id=NULL WHERE id=$1', [ch.row.linked_chat_id]);
    if (groupId !== null) {
      const g = await this.channel(actor, groupId);
      if (!g.row.megagroup) fail('MEGAGROUP_REQUIRED');
      await requireRight(this.ctx, g, actor, ADMIN.CHANGE_INFO);
      await this.ctx.db.all('UPDATE channels SET linked_chat_id=$2 WHERE id=$1', [g.id, ch.id]);
    }
    await this.ctx.db.all('UPDATE channels SET linked_chat_id=$2 WHERE id=$1', [ch.id, groupId]);
  }

  /** LST StatsService.get: admins only, and only for channels and supergroups with at least 500 members. */
  async getStats(uid: number, chId: number) {
    const peer = await this.channel(uid, chId);
    const a = await access(this.ctx, peer, uid);
    if (!a.admin) fail('CHAT_ADMIN_REQUIRED');
    if (peer.row.participants_count < LIMITS.statsMin) fail('STATS_UNAVAILABLE');
    const { db, clock } = this.ctx;
    const since = new Date(+clock.now() - 30 * 86400e3);
    const growth = await db.all(`SELECT date_trunc('day', joined_at) AS day, count(*)::int AS joined FROM participants WHERE peer_id=$1 AND joined_at >= $2 GROUP BY 1 ORDER BY 1`, [peer.id, since]);
    const posts = await db.all(
      `SELECT m.id, m.views, m.forwards, (SELECT count(*)::int FROM reactions r WHERE r.peer_id=m.peer_id AND r.msg_id=m.id) AS reactions
       FROM messages m WHERE m.peer_id=$1 AND m.published AND NOT m.deleted AND m.action IS NULL ORDER BY m.id DESC LIMIT 20`, [peer.id]);
    const sum = (k: string) => posts.reduce((n, p) => n + Number(p[k] ?? 0), 0);
    return {
      followers: peer.row.participants_count, growth, recentPosts: posts,
      viewsPerPost: posts.length ? Math.round(sum('views') / posts.length) : 0,
      sharesPerPost: posts.length ? Math.round(sum('forwards') / posts.length) : 0,
      reactionsPerPost: posts.length ? Math.round(sum('reactions') / posts.length) : 0,
    };
  }

  async participants(uid: number, peerId: number): Promise<Row[]> {
    const peer = await this.group(uid, peerId);
    const a = await access(this.ctx, peer, uid);
    if (!a.member) fail('CHANNEL_PRIVATE');
    if (peer.kind === 'channel' && peer.row.broadcast && !a.admin) fail('CHAT_ADMIN_REQUIRED');
    return this.ctx.db.all(`SELECT user_id, role, rank, admin_rights, joined_at FROM participants WHERE peer_id=$1 AND role IN ${ACTIVE} ORDER BY joined_at`, [peer.id]);
  }

  async adminLog(actor: number, peerId: number): Promise<Row[]> {
    const peer = await this.group(actor, peerId);
    if (!(await access(this.ctx, peer, actor)).admin) fail('CHAT_ADMIN_REQUIRED');
    return this.ctx.db.all('SELECT * FROM admin_log WHERE peer_id=$1 ORDER BY id DESC LIMIT 100', [peer.id]);
  }

  async info(uid: number, peerId: number): Promise<Row> {
    const peer = await this.group(uid, peerId);
    return { kind: peer.kind, ...peer.row, members: (await members(this.ctx, peer)).length };
  }
}
