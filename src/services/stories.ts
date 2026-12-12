import { fail } from '../domain/errors.js';
import { ADMIN, LIMITS, boostLevel, pick } from '../domain/rules.js';
import type { Row } from '../infra/db.js';
import { type Ctx, A, access, canSee, getUser, isContact, isPremium, peerById, requireRight } from './context.js';

/** Module 9: stories, boosts, giveaways. */
export class StoryService {
  constructor(private readonly ctx: Ctx) {}

  /**
   * Post a story as the user or as a channel. 24 h period for everyone; 6/12/48 h are Premium.
   * Daily limit 3 free / 100 Premium. Channel stories need POST_STORIES and boost level 1.
   */
  async post(uid: number, o: { mediaId: number; caption?: string; periodHours?: number; privacy?: 'everybody' | 'contacts'; channelId?: number }): Promise<Row> {
    const { db, clock } = this.ctx;
    const premium = await isPremium(this.ctx, uid);
    const hours = o.periodHours ?? 24;
    if (!(LIMITS.storyHours as readonly number[]).includes(hours)) fail('STORY_PERIOD_INVALID');
    if (hours !== 24 && !premium) fail('PREMIUM_ACCOUNT_REQUIRED');
    if ((o.caption ?? '').length > pick(premium, LIMITS.storyCaption)) fail('MEDIA_CAPTION_TOO_LONG');
    const media = (await db.one('SELECT owner_id, kind FROM media WHERE id=$1', [o.mediaId])) ?? fail('MEDIA_INVALID');
    if (media.owner_id !== uid || !['photo', 'video'].includes(media.kind)) fail('MEDIA_INVALID');
    let peerId = uid;
    if (o.channelId) {
      const ch = await peerById(this.ctx, o.channelId);
      if (ch?.kind !== 'channel') fail('PEER_ID_INVALID');
      await requireRight(this.ctx, ch!, uid, ADMIN.POST_STORIES);
      if (ch!.row.boost_level < 1) fail('BOOSTS_REQUIRED');
      peerId = ch!.id;
    } else {
      const today = (await db.one('SELECT count(*)::int AS n FROM stories WHERE peer_id=$1 AND created_at > $2', [uid, new Date(+clock.now() - 86400e3)]))!.n;
      if (today >= pick(premium, LIMITS.storiesPerDay)) fail('STORIES_TOO_MUCH');
    }
    const now = clock.now();
    return (await db.one(
      'INSERT INTO stories (peer_id, author_id, media_id, caption, privacy, created_at, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *',
      [peerId, uid, o.mediaId, o.caption ?? null, o.privacy ?? 'everybody', now, new Date(+now + hours * 3600e3)],
    ))!;
  }

  private async visible(viewer: number, s: Row): Promise<boolean> {
    if (new Date(s.expires_at) <= this.ctx.clock.now()) return false;
    if (s.peer_id === viewer) return true;
    const ch = await peerById(this.ctx, s.peer_id);
    if (ch?.kind === 'channel') return true;
    if (s.privacy === 'contacts') return isContact(this.ctx, s.peer_id, viewer);
    return canSee(this.ctx, viewer, s.peer_id, 'photo');
  }

  async view(viewer: number, storyId: number): Promise<Row> {
    const s = await this.ctx.db.one('SELECT * FROM stories WHERE id=$1', [storyId]);
    if (!s || !(await this.visible(viewer, s))) fail('STORY_NOT_FOUND');
    return s!;
  }

  /** Feed: active stories of the viewer's contacts and of channels they follow. */
  async feed(viewer: number): Promise<Row[]> {
    const rows = await this.ctx.db.all(
      `SELECT s.* FROM stories s WHERE s.expires_at > $2 AND (
         s.peer_id IN (SELECT contact_id FROM contacts WHERE user_id=$1)
         OR s.peer_id IN (SELECT peer_id FROM participants WHERE user_id=$1 AND role IN ('creator','admin','member','restricted')))
       ORDER BY s.created_at DESC`,
      [viewer, this.ctx.clock.now()],
    );
    const out: Row[] = [];
    for (const s of rows) if (await this.visible(viewer, s)) out.push(s);
    return out;
  }

  /** Boosts: Premium users get 4 slots, each boost expires after 1 year; reassigning a slot moves its boost to another channel. */
  async boost(uid: number, channelId: number, slot?: number): Promise<Row> {
    return this.ctx.db.tx(async () => {
      const { db } = this.ctx;
      const ch = await peerById(this.ctx, channelId);
      if (ch?.kind !== 'channel') fail('PEER_ID_INVALID');
      const slots = pick(await isPremium(this.ctx, uid), LIMITS.boostsPerUser);
      if (!slots) fail('PREMIUM_ACCOUNT_REQUIRED');
      // An expired boost frees its slot.
      const used = await db.all('SELECT * FROM boosts WHERE user_id=$1 AND expires_at > $2 ORDER BY slot', [uid, this.ctx.clock.now()]);
      let s = slot;
      if (s === undefined) {
        const usedSlots = new Set(used.map((b) => b.slot));
        s = Array.from({ length: slots }, (_, i) => i + 1).find((x) => !usedSlots.has(x));
        if (s === undefined) fail('BOOST_NOT_MODIFIED', 'all boost slots in use');
      }
      if (s! < 1 || s! > slots) fail('SLOTS_EMPTY');
      const prev = used.find((b) => b.slot === s);
      // LST applyBoost: a boost lasts one year from when it is applied.
      const until = new Date(+this.ctx.clock.now() + LIMITS.boostDays * 86400e3);
      await db.all('INSERT INTO boosts (user_id, slot, peer_id, expires_at) VALUES ($1,$2,$3,$4) ON CONFLICT (user_id, slot) DO UPDATE SET peer_id=$3, expires_at=$4', [uid, s, channelId, until]);
      if (prev && prev.peer_id !== channelId) await this.recountBoosts(prev.peer_id);
      return this.recountBoosts(channelId);
    });
  }

  async recountBoosts(channelId: number): Promise<Row> {
    const n = (await this.ctx.db.one('SELECT count(*)::int AS n FROM boosts WHERE peer_id=$1 AND expires_at > $2', [channelId, this.ctx.clock.now()]))!.n;
    await this.ctx.db.all('UPDATE channels SET boost_level=$2 WHERE id=$1', [channelId, boostLevel(n)]);
    return { channelId, boosts: n, level: boostLevel(n) };
  }

  async channelBoostStatus(uid: number, channelId: number): Promise<Row> {
    const ch = await peerById(this.ctx, channelId);
    if (ch?.kind !== 'channel') fail('PEER_ID_INVALID');
    if (!(await access(this.ctx, ch!, uid)).admin) fail('CHAT_ADMIN_REQUIRED');
    return this.recountBoosts(channelId);
  }

  /** Giveaway: Premium months (3/6/12, schema CHECK) or Stars to N random subscribers at untilDate; Stars prizes are prepaid. */
  async createGiveaway(actor: number, channelId: number, g: { prize: 'premium' | 'stars'; months?: number; stars?: number; quantity: number; countries?: string[]; onlyNew?: boolean; untilDate: Date }): Promise<Row> {
    const { db, clock } = this.ctx;
    const ch = await peerById(this.ctx, channelId);
    if (ch?.kind !== 'channel') fail('PEER_ID_INVALID');
    await requireRight(this.ctx, ch!, actor, ADMIN.POST);
    if (g.untilDate <= clock.now()) fail('GIVEAWAY_DATE_INVALID');
    if (g.prize === 'stars') {
      const cost = (g.stars ?? 0) * g.quantity;
      const bal = (await db.one('SELECT coalesce(sum(amount),0)::int AS b FROM star_transactions WHERE user_id=$1', [actor]))!.b;
      if (cost <= 0 || bal < cost) fail('BALANCE_TOO_LOW');
      await db.all(`INSERT INTO star_transactions (user_id, peer_id, amount, reason, created_at) VALUES ($1,$2,$3,'giveaway',$4)`, [actor, channelId, -cost, clock.now()]);
    }
    return (await db.one(
      `INSERT INTO giveaways (peer_id, prize, months, stars, quantity, countries, only_new, created_at, until_date)
       VALUES ($1,$2,$3,$4,$5,$6::text::varchar(2)[],$7,$8,$9) RETURNING *`,
      [channelId, g.prize, g.months ?? null, g.stars ?? null, g.quantity, `{${(g.countries ?? []).join(',')}}`, !!g.onlyNew, clock.now(), g.untilDate],
    ))!;
  }

  /** Job: draw due giveaways among eligible subscribers (not admins or bots; country filter; only-new = joined after creation). */
  async drawDue(): Promise<Row[]> {
    const { db, clock, bus } = this.ctx;
    const now = clock.now();
    const due = await db.all('SELECT * FROM giveaways WHERE NOT drawn AND until_date <= $1', [now]);
    for (const g of due) {
      const eligible = await db.all(
        `SELECT p.user_id FROM participants p JOIN users u ON u.id=p.user_id
         WHERE p.peer_id=$1 AND p.role IN ('member','restricted') AND NOT u.is_bot
           AND (cardinality($2::text::varchar(2)[])=0 OR u.country = ANY($2::text::varchar(2)[])) AND (NOT $3 OR p.joined_at >= $4)`,
        [g.peer_id, `{${g.countries.join(',')}}`, g.only_new, g.created_at],
      );
      const pool = eligible.map((e) => e.user_id as number);
      for (let i = pool.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [pool[i], pool[j]] = [pool[j], pool[i]];
      }
      const winners = pool.slice(0, g.quantity);
      for (const w of winners) {
        if (g.prize === 'premium') {
          await db.all(`UPDATE users SET premium_until = greatest(coalesce(premium_until,$2),$2) + $3 * interval '30 days' WHERE id=$1`, [w, now, g.months]);
        } else {
          await db.all(`INSERT INTO star_transactions (user_id, peer_id, amount, reason, created_at) VALUES ($1,$2,$3,'giveaway',$4)`, [w, g.peer_id, g.stars, now]);
        }
        bus.publish(w, { type: 'giveawayWon', giveawayId: g.id, prize: g.prize }, true);
      }
      await db.all('UPDATE giveaways SET drawn=true, winners=$2::text::bigint[] WHERE id=$1', [g.id, A(winners)]);
      g.winners = winners;
    }
    return due;
  }
}
