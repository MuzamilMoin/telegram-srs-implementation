import { fail } from '../domain/errors.js';
import { ADMIN, LIMITS, pick } from '../domain/rules.js';
import { type Ctx, A, canSee, getUser, isPremium, peerById, requireRight } from './context.js';

const USERNAME_RE = /^[a-z][a-z0-9_]{4,31}$/;

/** Module 2: profile, usernames, contacts, blocking, privacy. */
export class ProfileService {
  constructor(private readonly ctx: Ctx) {}

  async updateProfile(uid: number, p: { firstName?: string; lastName?: string; bio?: string; birthday?: string }) {
    const premium = await isPremium(this.ctx, uid);
    if (p.bio && p.bio.length > pick(premium, LIMITS.bio)) fail('ABOUT_TOO_LONG');
    if (p.firstName !== undefined && !p.firstName.trim()) fail('FIRSTNAME_INVALID');
    return this.ctx.db.one(
      `UPDATE users SET first_name=coalesce($2,first_name), last_name=coalesce($3,last_name), bio=coalesce($4,bio), birthday=coalesce($5::date,birthday) WHERE id=$1 RETURNING id, first_name, last_name, bio, birthday`,
      [uid, p.firstName ?? null, p.lastName ?? null, p.bio ?? null, p.birthday ?? null],
    );
  }

  async setEmojiStatus(uid: number, emojiId: number | null): Promise<void> {
    if (!(await isPremium(this.ctx, uid))) fail('PREMIUM_ACCOUNT_REQUIRED');
    await this.ctx.db.all('UPDATE users SET emoji_status=$2 WHERE id=$1', [uid, emojiId]);
  }

  /** Username for the user, or for a channel the user administers (peerId). null removes it. */
  async setUsername(uid: number, username: string | null, peerId?: number): Promise<void> {
    const { db } = this.ctx;
    const owner = peerId ?? uid;
    if (peerId) {
      const peer = (await peerById(this.ctx, peerId)) ?? fail('PEER_ID_INVALID');
      if (peer.kind !== 'channel') fail('CHAT_NOT_SUPPORTED');
      await requireRight(this.ctx, peer, uid, ADMIN.CHANGE_INFO);
    }
    if (username !== null) {
      username = username.toLowerCase();
      if (!USERNAME_RE.test(username) || username.endsWith('_')) fail('USERNAME_INVALID');
      const taken = await db.one('SELECT peer_id FROM usernames WHERE username=$1', [username]);
      if (taken && taken.peer_id !== owner) fail('USERNAME_OCCUPIED');
      if (taken) return;
    }
    await db.all('DELETE FROM usernames WHERE peer_id=$1 AND NOT collectible', [owner]);
    if (username !== null) await db.all('INSERT INTO usernames (username, peer_id) VALUES ($1,$2)', [username, owner]);
  }

  /** LST toggleCollectible: only a collectible username the peer owns (Fragment) can be (de)activated. */
  async toggleCollectible(uid: number, username: string, active: boolean, peerId?: number): Promise<void> {
    const owner = peerId ?? uid;
    if (peerId) await requireRight(this.ctx, (await peerById(this.ctx, peerId)) ?? fail('PEER_ID_INVALID'), uid, ADMIN.CHANGE_INFO);
    const r = await this.ctx.db.one('SELECT * FROM usernames WHERE username=$1', [username.toLowerCase()]);
    if (!r || !r.collectible || Number(r.peer_id) !== owner) fail('USERNAME_NOT_OWNED');
    await this.ctx.db.all('UPDATE usernames SET active=$2 WHERE username=$1', [r!.username, active]);
  }

  /** UsernameService.reorder: the first active username is the one shown. */
  async reorderUsernames(uid: number, order: string[]): Promise<void> {
    const own = await this.ctx.db.all('SELECT username FROM usernames WHERE peer_id=$1', [uid]);
    const names = new Set(own.map((r) => r.username));
    if (order.length !== names.size || order.some((n) => !names.has(n.toLowerCase()))) fail('ORDER_INVALID');
    for (const [i, n] of order.entries()) await this.ctx.db.all('UPDATE usernames SET sort_order=$2 WHERE username=$1', [n.toLowerCase(), i]);
  }

  /** LST setPhoto: video avatars at most 10 s. */
  async setPhoto(uid: number, data: string, isVideo = false, durationSec = 0): Promise<{ id: number }> {
    if (isVideo && durationSec > LIMITS.profileVideoSec) fail('VIDEO_TOO_LONG');
    if (!data) fail('PHOTO_INVALID');
    const key = `profile/${uid}/${this.ctx.clock.now().getTime()}`;
    await this.ctx.gw.storage.put(key, Buffer.from(data, 'base64'));
    const r = await this.ctx.db.one('INSERT INTO profile_photos (peer_id, storage_key, is_video, created_at) VALUES ($1,$2,$3,$4) RETURNING id', [uid, key, isVideo, this.ctx.clock.now()]);
    return { id: Number(r!.id) };
  }

  /** LST setPersonalChannel: the user must be the creator of a public (username) broadcast channel. */
  async setPersonalChannel(uid: number, channelId: number | null): Promise<void> {
    if (channelId !== null) {
      const ch = await this.ctx.db.one('SELECT * FROM channels WHERE id=$1', [channelId]);
      const pub = await this.ctx.db.one('SELECT 1 FROM usernames WHERE peer_id=$1 AND active', [channelId]);
      if (!ch || Number(ch.creator_id) !== uid || !ch.broadcast || !pub) fail('CHANNEL_INVALID');
    }
    await this.ctx.db.all('UPDATE users SET personal_channel_id=$2 WHERE id=$1', [uid, channelId]);
  }

  async resolveUsername(username: string): Promise<{ peerId: number }> {
    const r = await this.ctx.db.one('SELECT peer_id FROM usernames WHERE username=$1 AND active', [username.toLowerCase()]);
    return { peerId: r?.peer_id ?? fail('USERNAME_NOT_OCCUPIED') };
  }

  /** Profile as the viewer may see it: phone, last seen, bio and birthday follow the owner's privacy rules. */
  async getProfile(viewer: number, id: number) {
    const u = await getUser(this.ctx, id);
    if (await this.isBlocked(id, viewer)) return { id, firstName: u.first_name, lastName: u.last_name };
    const see = (k: string) => canSee(this.ctx, viewer, id, k);
    const uname = await this.ctx.db.one('SELECT username FROM usernames WHERE peer_id=$1 AND active ORDER BY sort_order LIMIT 1', [id]);
    // Reciprocity: hiding your own last seen from someone hides theirs from you, unless you are Premium.
    const seesLast = (await see('last_seen')) && ((await canSee(this.ctx, id, viewer, 'last_seen')) || (await isPremium(this.ctx, viewer)));
    const premium = !!u.premium_until && new Date(u.premium_until) > this.ctx.clock.now();
    const ph = await this.ctx.db.one('SELECT id, is_video FROM profile_photos WHERE peer_id=$1 ORDER BY id DESC LIMIT 1', [id]);
    return {
      id, firstName: u.first_name, lastName: u.last_name, isBot: u.is_bot, username: uname?.username ?? null,
      // Video avatars play everywhere (chat list, messages) only for Premium owners; others show the first frame.
      photo: ph ? { id: Number(ph.id), isVideo: !!ph.is_video, animated: !!ph.is_video && premium } : null,
      phone: (await see('phone')) ? u.phone : null,
      lastSeen: seesLast ? u.last_seen : 'recently',
      bio: (await see('bio')) ? u.bio : null,
      birthday: (await see('birthday')) ? u.birthday : null,
      premium,
      personalChannelId: u.personal_channel_id ?? null,
    };
  }

  async setPrivacy(uid: number, key: string, base: string, always: number[] = [], never: number[] = []): Promise<void> {
    if (key === 'messages' && base === 'nobody') fail('PRIVACY_VALUE_INVALID');
    await this.ctx.db.all(
      `INSERT INTO privacy_rules (user_id, key, base, always_ids, never_ids) VALUES ($1,$2,$3,$4::text::bigint[],$5::text::bigint[])
       ON CONFLICT (user_id, key) DO UPDATE SET base=$3, always_ids=$4::text::bigint[], never_ids=$5::text::bigint[]`,
      [uid, key, base, A(always), A(never)],
    );
  }

  async addContact(uid: number, contactId: number): Promise<void> {
    if (uid === contactId) fail('CONTACT_ID_INVALID');
    await getUser(this.ctx, contactId);
    await this.ctx.db.all('INSERT INTO contacts VALUES ($1,$2) ON CONFLICT DO NOTHING', [uid, contactId]);
  }

  async deleteContact(uid: number, contactId: number): Promise<void> {
    await this.ctx.db.all('DELETE FROM contacts WHERE user_id=$1 AND contact_id=$2', [uid, contactId]);
  }

  async block(uid: number, target: number): Promise<void> {
    if (uid === target) fail('CONTACT_ID_INVALID');
    await getUser(this.ctx, target);
    await this.ctx.db.all('INSERT INTO blocks VALUES ($1,$2) ON CONFLICT DO NOTHING', [uid, target]);
  }

  async unblock(uid: number, target: number): Promise<void> {
    await this.ctx.db.all('DELETE FROM blocks WHERE user_id=$1 AND blocked_id=$2', [uid, target]);
  }

  private async isBlocked(blocker: number, target: number): Promise<boolean> {
    return !!(await this.ctx.db.one('SELECT 1 FROM blocks WHERE user_id=$1 AND blocked_id=$2', [blocker, target]));
  }

  async setSettings(uid: number, s: { archiveNonContacts?: boolean; defaultHistoryTtl?: number }): Promise<void> {
    if (s.defaultHistoryTtl !== undefined && !(LIMITS.historyTtl as readonly number[]).includes(s.defaultHistoryTtl)) fail('TTL_PERIOD_INVALID');
    await this.ctx.db.all('UPDATE users SET archive_non_contacts=coalesce($2,archive_non_contacts), default_history_ttl=coalesce($3,default_history_ttl) WHERE id=$1', [uid, s.archiveNonContacts ?? null, s.defaultHistoryTtl ?? null]);
  }
}
