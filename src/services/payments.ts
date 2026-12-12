import { randomBytes } from 'node:crypto';
import { fail } from '../domain/errors.js';
import { LIMITS } from '../domain/rules.js';
import type { Row } from '../infra/db.js';
import { type Ctx, isPremium, peerById } from './context.js';
import type { BotService } from './bots.js';

/** Module 11: Premium, Telegram Stars (XTR), bot invoices, refunds, paid reactions, paid media, sponsored messages. */
export class PaymentService {
  constructor(private readonly ctx: Ctx, private readonly bots: BotService) {}

  async balance(uid: number): Promise<number> {
    return (await this.ctx.db.one('SELECT coalesce(sum(amount),0)::int AS b FROM star_transactions WHERE user_id=$1', [uid]))!.b;
  }

  async transactions(uid: number): Promise<Row[]> {
    return this.ctx.db.all('SELECT * FROM star_transactions WHERE user_id=$1 ORDER BY id DESC', [uid]);
  }

  private async tx(uid: number, amount: number, reason: string, extra: { peerId?: number; chargeId?: number; msgId?: number; externalId?: string } = {}): Promise<Row> {
    return (await this.ctx.db.one(
      'INSERT INTO star_transactions (user_id, peer_id, amount, reason, charge_id, msg_id, external_id, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *',
      [uid, extra.peerId ?? null, amount, reason, extra.chargeId ?? null, extra.msgId ?? null, extra.externalId ?? null, this.ctx.clock.now()],
    ))!;
  }

  /** Debit fails with BALANCE_TOO_LOW: a Stars balance never goes negative. */
  private async debit(uid: number, amount: number, reason: string, extra: { peerId?: number; msgId?: number } = {}): Promise<Row> {
    if (amount < LIMITS.starsMin) fail('STARS_AMOUNT_INVALID');
    // Row lock on the payer: two concurrent payments cannot both pass the balance check.
    if (this.ctx.db.inTransaction) await this.ctx.db.all('SELECT 1 FROM users WHERE id=$1 FOR UPDATE', [uid]);
    if ((await this.balance(uid)) < amount) fail('BALANCE_TOO_LOW');
    return this.tx(uid, -amount, reason, extra);
  }

  /** Premium bought through an app store: the receipt is verified with the store and can be used once. */
  async buyPremium(uid: number, store: string, receipt: string): Promise<Row> {
    return this.ctx.db.tx(async () => {
      const { db, clock } = this.ctx;
      const r = await this.ctx.gw.store.verify(store, receipt);
      if (!r.valid || r.product !== 'premium' || !r.months) fail('RECEIPT_INVALID');
      if (await db.one('SELECT 1 FROM premium_subscriptions WHERE receipt=$1', [receipt])) fail('RECEIPT_DUPLICATE');
      const u = (await db.one('SELECT premium_until FROM users WHERE id=$1', [uid]))!;
      const now = clock.now();
      const start = u.premium_until && new Date(u.premium_until) > now ? new Date(u.premium_until) : now;
      const end = new Date(+start + r.months! * 30 * 86400e3);
      await db.all('INSERT INTO premium_subscriptions (user_id, store, receipt, starts_at, ends_at) VALUES ($1,$2,$3,$4,$5)', [uid, store, receipt, start, end]);
      await db.all('UPDATE users SET premium_until=$2 WHERE id=$1', [uid, end]);
      return { premiumUntil: end };
    });
  }

  /** Stars bought through an app store; external_id UNIQUE stops a receipt being credited twice. */
  async buyStars(uid: number, store: string, receipt: string): Promise<number> {
    return this.ctx.db.tx(async () => {
      const r = await this.ctx.gw.store.verify(store, receipt);
      if (!r.valid || r.product !== 'stars' || !r.stars) fail('RECEIPT_INVALID');
      if (await this.ctx.db.one('SELECT 1 FROM star_transactions WHERE external_id=$1', [receipt])) fail('RECEIPT_DUPLICATE');
      await this.tx(uid, r.stars!, 'purchase', { externalId: receipt });
      return this.balance(uid);
    });
  }

  /** Digital goods from bots are paid in Stars only (currency XTR). */
  async createInvoiceLink(botId: number, title: string, payload: string, amount: number): Promise<string> {
    if (amount < LIMITS.starsMin || amount > 100000) fail('STARS_AMOUNT_INVALID');
    const slug = randomBytes(12).toString('base64url');
    await this.ctx.db.all("INSERT INTO invoices (slug, bot_id, title, payload, amount, currency) VALUES ($1,$2,$3,$4,$5,'XTR')", [slug, botId, title, payload, amount]);
    return `https://t.me/$${slug}`;
  }

  async invoice(slug: string): Promise<Row> {
    return (await this.ctx.db.one('SELECT * FROM invoices WHERE slug=$1', [slug])) ?? fail('INVOICE_INVALID');
  }

  /** LST pay: balance check, debit, credit and the queued bot update in ONE transaction; the webhook call runs after commit. */
  async payInvoice(uid: number, slug: string): Promise<Row> {
    return this.ctx.db.tx(async () => {
      const inv = await this.invoice(slug.replace(/^https:\/\/t\.me\/\$/, ''));
      const charge = await this.debit(uid, inv.amount, 'invoice', { peerId: inv.bot_id });
      await this.ctx.db.all('UPDATE star_transactions SET charge_id=id WHERE id=$1', [charge.id]);
      await this.tx(inv.bot_id, inv.amount, 'invoice', { peerId: uid, chargeId: charge.id });
      await this.bots.notify(inv.bot_id, {
        message: { from: { id: uid }, chat: { id: uid, type: 'private' }, successful_payment: { currency: 'XTR', total_amount: inv.amount, invoice_payload: inv.payload, telegram_payment_charge_id: String(charge.id) } },
      });
      return { chargeId: charge.id, amount: inv.amount };
    });
  }

  /** LST withdraw: only Stars earned more than 21 days ago can be withdrawn (to TON via Fragment). */
  async withdraw(uid: number, amount: number): Promise<Row> {
    return this.ctx.db.tx(async () => {
      const { db, clock } = this.ctx;
      if (!Number.isInteger(amount) || amount < LIMITS.starsMin) fail('STARS_AMOUNT_INVALID');
      const holdFrom = new Date(+clock.now() - LIMITS.withdrawHoldDays * 86400e3);
      const r = (await db.one(
        'SELECT coalesce(sum(amount) FILTER (WHERE amount < 0 OR created_at <= $2), 0)::int AS available FROM star_transactions WHERE user_id=$1',
        [uid, holdFrom],
      ))!;
      if (r.available < amount) fail('BALANCE_TOO_LOW', `only ${r.available} Stars are past the ${LIMITS.withdrawHoldDays}-day hold`);
      const t = await this.tx(uid, -amount, 'withdraw');
      return { id: t.id, amount, available: r.available - amount, status: 'pending' };
    });
  }

  /** Bot refunds a Stars payment once. */
  async refund(botId: number, userId: number, chargeId: number): Promise<void> {
    return this.ctx.db.tx(async () => {
      const { db } = this.ctx;
      const c = await db.one("SELECT * FROM star_transactions WHERE id=$1 AND user_id=$2 AND peer_id=$3 AND reason='invoice'", [chargeId, userId, botId]);
      if (!c) fail('CHARGE_ID_INVALID');
      if (c!.refunded) fail('CHARGE_ALREADY_REFUNDED');
      await this.debit(botId, -c!.amount, 'refund', { peerId: userId });
      await this.tx(userId, -c!.amount, 'refund', { peerId: botId, chargeId });
      await db.all('UPDATE star_transactions SET refunded=true WHERE id=$1', [chargeId]);
    });
  }

  /** Paid reaction (Stars) on a channel post; Stars go to the channel creator. */
  async sendPaidReaction(uid: number, channelId: number, msgId: number, stars: number): Promise<Row> {
    return this.ctx.db.tx(async () => {
      const { db, clock } = this.ctx;
      const ch = await peerById(this.ctx, channelId);
      if (ch?.kind !== 'channel' || !ch.row.broadcast) fail('PEER_ID_INVALID');
      if (stars > LIMITS.starsMax) fail('STARS_AMOUNT_INVALID');
      if (!(await db.one('SELECT 1 FROM messages WHERE peer_id=$1 AND id=$2 AND NOT deleted', [channelId, msgId]))) fail('MESSAGE_ID_INVALID');
      await this.debit(uid, stars, 'reaction', { peerId: channelId, msgId });
      if (ch!.row.creator_id) await this.tx(ch!.row.creator_id, stars, 'reaction', { peerId: uid, msgId });
      return (await db.one(
        `INSERT INTO reactions (peer_id, msg_id, user_id, reaction, stars, created_at) VALUES ($1,$2,$3,'paid',$4,$5)
         ON CONFLICT (peer_id, msg_id, user_id, reaction) DO UPDATE SET stars = reactions.stars + $4 RETURNING *`,
        [channelId, msgId, uid, stars, clock.now()],
      ))!;
    });
  }

  /** Unlock paid media once; Stars go to the media owner. */
  async purchasePaidMedia(uid: number, mediaId: number): Promise<Row> {
    return this.ctx.db.tx(async () => {
      const { db } = this.ctx;
      const m = await db.one("SELECT * FROM media WHERE id=$1 AND kind='paid'", [mediaId]);
      if (!m) fail('MEDIA_INVALID');
      if (m!.owner_id === uid || (await db.one('SELECT 1 FROM paid_media_purchases WHERE user_id=$1 AND media_id=$2', [uid, mediaId]))) fail('MEDIA_ALREADY_PURCHASED');
      await this.debit(uid, m!.stars_price, 'paid_media', { peerId: m!.owner_id });
      if (m!.owner_id) await this.tx(m!.owner_id, m!.stars_price, 'paid_media', { peerId: uid });
      await db.all('INSERT INTO paid_media_purchases VALUES ($1,$2)', [uid, mediaId]);
      return { mediaId, items: m!.paid_items };
    });
  }

  /** Sponsored messages show only in public broadcast channels with at least 1000 subscribers; Premium users may hide them. */
  async sponsoredFor(uid: number, channelId: number): Promise<Row[]> {
    const { db } = this.ctx;
    const ch = await peerById(this.ctx, channelId);
    if (ch?.kind !== 'channel' || !ch.row.broadcast || ch.row.participants_count < LIMITS.sponsoredMinSubscribers) return [];
    // Sponsored messages appear only in public channels (an active username).
    if (!(await db.one('SELECT 1 FROM usernames WHERE peer_id=$1 AND active', [channelId]))) return [];
    const u = (await db.one('SELECT hide_sponsored FROM users WHERE id=$1', [uid]))!;
    if (u.hide_sponsored && (await isPremium(this.ctx, uid))) return [];
    const ads = await db.all('SELECT * FROM sponsored_messages WHERE channel_id IS DISTINCT FROM $1 ORDER BY random() LIMIT 1', [channelId]);
    for (const a of ads) await db.all('UPDATE sponsored_messages SET views=views+1 WHERE id=$1', [a.id]);
    return ads;
  }

  async clickSponsored(id: number): Promise<void> {
    await this.ctx.db.all('UPDATE sponsored_messages SET clicks=clicks+1 WHERE id=$1', [id]);
  }

  async toggleHideSponsored(uid: number, hide: boolean): Promise<void> {
    if (hide && !(await isPremium(this.ctx, uid))) fail('PREMIUM_ACCOUNT_REQUIRED');
    await this.ctx.db.all('UPDATE users SET hide_sponsored=$2 WHERE id=$1', [uid, hide]);
  }
}
