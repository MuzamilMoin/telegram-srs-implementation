import { fail } from '../domain/errors.js';
import { LIMITS } from '../domain/rules.js';
import type { Row } from '../infra/db.js';
import { type Ctx, type Peer, J, isContact, isPremium, otherUser } from './context.js';
import type { BotService } from './bots.js';
import type { MessageService } from './messages.js';

/** Weekly opening intervals in minutes from Monday 00:00 local time (0..10080), like Telegram Business. */
export type WorkHours = { start: number; end: number }[];
export type AutoReply = { text: string; audience?: 'all' | 'non_contacts'; noActivityDays?: number };

const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

/** Minute of the week (Monday 00:00 = 0) at `date` in `timeZone`. */
export function minuteOfWeek(date: Date, timeZone: string): number {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date).map((p) => [p.type, p.value]));
  return DAYS.indexOf(parts.weekday) * 1440 + Number(parts.hour) * 60 + Number(parts.minute);
}

/** Module 11b: Telegram Business (Premium): hours, location, greeting and away messages, quick replies, connected bot. */
export class BusinessService {
  constructor(private readonly ctx: Ctx, private readonly msgs: MessageService, private readonly bots: BotService) {
    ctx.hooks.onMessage.push((m, peer) => this.onMessage(m, peer));
  }

  private async premium(uid: number): Promise<void> {
    if (!(await isPremium(this.ctx, uid))) fail('PREMIUM_ACCOUNT_REQUIRED');
  }

  private async upsert(uid: number, column: string, value: unknown, extra = ''): Promise<Row> {
    await this.premium(uid);
    return (await this.ctx.db.one(
      `INSERT INTO business_profiles (user_id, ${column}) VALUES ($1, $2) ON CONFLICT (user_id) DO UPDATE SET ${column}=$2 ${extra} RETURNING *`,
      [uid, value],
    ))!;
  }

  async profile(uid: number): Promise<Row | undefined> {
    return this.ctx.db.one('SELECT * FROM business_profiles WHERE user_id=$1', [uid]);
  }

  async setBusinessHours(uid: number, hours: WorkHours, timeZone: string): Promise<Row> {
    try { new Intl.DateTimeFormat('en-US', { timeZone }); } catch { fail('TIMEZONE_INVALID'); }
    for (const h of hours) if (!(Number.isInteger(h.start) && Number.isInteger(h.end) && h.start >= 0 && h.end <= 10080 && h.start < h.end)) fail('BUSINESS_WORK_HOURS_INVALID');
    // LST setHours: intervals must not overlap.
    const sorted = [...hours].sort((a, b) => a.start - b.start);
    for (let i = 1; i < sorted.length; i++) if (sorted[i].start < sorted[i - 1].end) fail('BUSINESS_WORK_HOURS_INVALID', 'intervals overlap');
    await this.upsert(uid, 'work_hours', J(hours));
    return (await this.ctx.db.one('UPDATE business_profiles SET timezone=$2 WHERE user_id=$1 RETURNING *', [uid, timeZone]))!;
  }

  async setLocation(uid: number, address: string, lat?: number, lng?: number): Promise<Row> {
    await this.upsert(uid, 'address', address);
    return (await this.ctx.db.one('UPDATE business_profiles SET lat=$2, lng=$3 WHERE user_id=$1 RETURNING *', [uid, lat ?? null, lng ?? null]))!;
  }

  /** Greeting: sent to a customer who writes after noActivityDays (7..28) without messages. */
  async setGreeting(uid: number, g: AutoReply | null): Promise<Row> {
    if (g && (!g.text || ![7, 14, 21, 28].includes(g.noActivityDays ?? 7))) fail('BUSINESS_GREETING_INVALID');
    return this.upsert(uid, 'greeting', g ? J({ audience: 'all', noActivityDays: 7, ...g }) : null);
  }

  /** Away message: sent outside business hours, at most once per chat every 3 h. */
  async setAwayMessage(uid: number, a: AutoReply | null): Promise<Row> {
    if (a && !a.text) fail('BUSINESS_AWAY_INVALID');
    return this.upsert(uid, 'away', a ? J({ audience: 'all', ...a }) : null);
  }

  /** Quick replies: up to 100 shortcuts, each up to 20 messages. Shortcut format is a schema CHECK. */
  async saveQuickReply(uid: number, shortcut: string, messages: string[]): Promise<void> {
    const { db } = this.ctx;
    await this.premium(uid);
    if (!messages.length || messages.length > LIMITS.quickReplyMessages) fail('QUICK_REPLY_MESSAGES_INVALID');
    for (const t of messages) if (!t || t.length > LIMITS.text) fail('MESSAGE_TOO_LONG');
    const exists = await db.one('SELECT 1 FROM quick_replies WHERE user_id=$1 AND shortcut=$2', [uid, shortcut]);
    if (!exists && (await db.one('SELECT count(*)::int AS n FROM quick_replies WHERE user_id=$1', [uid]))!.n >= LIMITS.quickReplies) fail('QUICK_REPLIES_TOO_MUCH');
    await db.all('INSERT INTO quick_replies VALUES ($1,$2,$3::text::jsonb) ON CONFLICT (user_id, shortcut) DO UPDATE SET messages=$3::text::jsonb', [uid, shortcut, J(messages)]);
  }

  async quickReplies(uid: number): Promise<Row[]> {
    return this.ctx.db.all('SELECT * FROM quick_replies WHERE user_id=$1 ORDER BY shortcut', [uid]);
  }

  async sendQuickReply(uid: number, peerId: number, shortcut: string): Promise<Row[]> {
    await this.premium(uid);
    const q = (await this.ctx.db.one('SELECT messages FROM quick_replies WHERE user_id=$1 AND shortcut=$2', [uid, shortcut])) ?? fail('SHORTCUT_INVALID');
    const out: Row[] = [];
    for (const text of q.messages as string[]) out.push(await this.msgs.send(uid, peerId, { text }));
    return out;
  }

  /** Connect a bot (any bot the user can name) that receives and may answer the business chats. */
  async connectBot(uid: number, botId: number | null, canReply = false): Promise<Row> {
    if (botId !== null && !(await this.ctx.db.one('SELECT 1 FROM bots WHERE user_id=$1', [botId]))) fail('BOT_INVALID');
    await this.upsert(uid, 'connected_bot', botId);
    return (await this.ctx.db.one('UPDATE business_profiles SET bot_can_reply=$2 WHERE user_id=$1 RETURNING *', [uid, canReply && botId !== null]))!;
  }

  /** A connected bot with reply rights answers on behalf of the business account. */
  async botReply(botId: number, businessUid: number, customerId: number, text: string): Promise<Row> {
    const p = await this.profile(businessUid);
    if (!p || p.connected_bot !== botId || !p.bot_can_reply) fail('BUSINESS_CONNECTION_INVALID');
    return this.msgs.send(businessUid, customerId, { text, viaBot: botId, auto: true });
  }

  isOpen(p: Row, at: Date): boolean {
    if (!p.work_hours?.length || !p.timezone) return true;
    const m = minuteOfWeek(at, p.timezone);
    return (p.work_hours as WorkHours).some((h) => m >= h.start && m < h.end);
  }

  /** Incoming private message to a Premium business account: greeting, away message, connected bot. */
  private async onMessage(m: Row, peer: Peer): Promise<void> {
    if (peer.kind !== 'private' || m.action) return;
    const { db, clock } = this.ctx;
    const owner = otherUser(peer, m.from_id);
    if (owner === m.from_id) return;
    const p = await this.profile(owner);
    if (!p || !(await isPremium(this.ctx, owner))) return;
    const customer = m.from_id as number;
    const now = clock.now();
    const audienceOk = async (r: AutoReply) => r.audience !== 'non_contacts' || !(await isContact(this.ctx, owner, customer));

    if (p.greeting && (await audienceOk(p.greeting))) {
      const days = p.greeting.noActivityDays ?? 7;
      const recent = await db.one('SELECT 1 FROM messages WHERE peer_id=$1 AND id<>$2 AND date > $3 AND action IS NULL LIMIT 1', [peer.id, m.id, new Date(+now - days * 86400e3)]);
      if (!recent) await this.msgs.send(owner, customer, { text: p.greeting.text, auto: true });
    }
    if (p.away && !this.isOpen(p, now) && (await audienceOk(p.away))) {
      const d = await db.one('SELECT last_away_at FROM dialogs WHERE user_id=$1 AND peer_id=$2', [customer, peer.id]);
      if (!d?.last_away_at || +now - +new Date(d.last_away_at) >= LIMITS.awayEverySec * 1000) {
        await this.msgs.send(owner, customer, { text: p.away.text, auto: true });
        await db.all('UPDATE dialogs SET last_away_at=$3 WHERE user_id=$1 AND peer_id=$2', [customer, peer.id, now]);
      }
    }
    if (p.connected_bot) {
      await this.bots.notify(p.connected_bot, {
        business_message: { business_connection_id: String(owner), message_id: m.id, from: { id: customer }, chat: { id: customer, type: 'private' }, text: m.text },
      });
    }
  }
}
