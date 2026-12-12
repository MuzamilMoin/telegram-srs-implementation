import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { fail } from '../domain/errors.js';
import { LIMITS } from '../domain/rules.js';
import type { Row } from '../infra/db.js';
import { type Ctx, type Peer, J, getUser, resolvePeer } from './context.js';
import type { MessageService } from './messages.js';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/** Module 10: bots (Bot API tokens, updates by long polling or webhook, commands, keyboards, inline mode, Mini Apps). */
export class BotService {
  private readonly inlineAnswers = new Map<string, unknown[]>();

  constructor(private readonly ctx: Ctx, private readonly msgs: MessageService) {
    ctx.hooks.onMessage.push((m, peer, recipients) => this.onMessage(m, peer, recipients));
  }

  /** BotFather: username must end in "bot"; at most 20 bots per owner. Returns the token once. */
  async create(ownerId: number, name: string, username: string): Promise<{ botId: number; token: string }> {
    const { db, clock } = this.ctx;
    const un = username.toLowerCase();
    if (!/^[a-z][a-z0-9_]{4,31}$/.test(un) || !un.endsWith('bot')) fail('BOT_USERNAME_INVALID');
    if (await db.one('SELECT 1 FROM usernames WHERE username=$1', [un])) fail('USERNAME_OCCUPIED');
    const n = (await db.one('SELECT count(*)::int AS n FROM bots WHERE owner_id=$1', [ownerId]))!.n;
    if (n >= LIMITS.botsPerOwner) fail('BOTS_TOO_MUCH');
    const u = (await db.one('INSERT INTO users (first_name, is_bot, created_at) VALUES ($1, true, $2) RETURNING id', [name, clock.now()]))!;
    const token = `${u.id}:${randomBytes(24).toString('base64url')}`;
    await db.all('INSERT INTO bots (user_id, owner_id, token_hash) VALUES ($1,$2,$3)', [u.id, ownerId, sha(token)]);
    await db.all('INSERT INTO usernames (username, peer_id) VALUES ($1,$2)', [un, u.id]);
    return { botId: u.id, token };
  }

  /** Only a hash of the token is stored. */
  async authenticate(token: string): Promise<number> {
    const b = await this.ctx.db.one('SELECT user_id FROM bots WHERE token_hash=$1', [sha(token)]);
    return b?.user_id ?? fail('BOT_TOKEN_INVALID');
  }

  async revokeToken(ownerId: number, botId: number): Promise<string> {
    const b = await this.ctx.db.one('SELECT 1 FROM bots WHERE user_id=$1 AND owner_id=$2', [botId, ownerId]);
    if (!b) fail('BOT_INVALID');
    const token = `${botId}:${randomBytes(24).toString('base64url')}`;
    await this.ctx.db.all('UPDATE bots SET token_hash=$2 WHERE user_id=$1', [botId, sha(token)]);
    return token;
  }

  async getMe(botId: number): Promise<Row> {
    const u = await getUser(this.ctx, botId);
    const un = await this.ctx.db.one('SELECT username FROM usernames WHERE peer_id=$1', [botId]);
    return { id: botId, is_bot: true, first_name: u.first_name, username: un?.username };
  }

  /** A bot may message a user only after the user has written to it first. */
  async sendMessage(botId: number, chatId: number, text: string, replyMarkup?: unknown): Promise<Row> {
    const { db } = this.ctx;
    if (await db.one('SELECT 1 FROM users WHERE id=$1', [chatId])) {
      const peer = await resolvePeer(this.ctx, botId, chatId);
      if (!(await db.one('SELECT 1 FROM messages WHERE peer_id=$1 AND from_id=$2 LIMIT 1', [peer.id, chatId]))) fail('BOT_CANT_INITIATE');
    }
    return this.msgs.send(botId, chatId, { text, replyMarkup });
  }

  private async enqueue(botId: number, payload: Record<string, unknown>): Promise<number> {
    const { db, clock } = this.ctx;
    const b = (await db.one('UPDATE bots SET next_update_id=next_update_id+1 WHERE user_id=$1 RETURNING next_update_id-1 AS id, webhook_url', [botId]))!;
    await db.all('INSERT INTO bot_updates (bot_id, update_id, payload, created_at) VALUES ($1,$2,$3::text::jsonb,$4)', [botId, b.id, J({ update_id: b.id, ...payload }), clock.now()]);
    // The update row is saved in the caller's transaction (outbox); the HTTP call runs only after commit,
    // so a slow webhook never holds the caller's row locks, and a rolled-back action is never announced.
    if (b.webhook_url) db.afterCommit(() => this.dispatch(botId));
    return b.id;
  }

  /** Privacy mode: in groups a bot sees only commands, mentions and replies to its own messages. */
  private async onMessage(m: Row, peer: Peer, recipients: number[]): Promise<void> {
    const { db } = this.ctx;
    const bots = await db.all(
      'SELECT b.user_id, b.privacy_mode, u.username FROM bots b LEFT JOIN usernames u ON u.peer_id=b.user_id WHERE b.user_id = ANY($1::text::bigint[])',
      [`{${recipients.join(',')}}`],
    );
    for (const b of bots) {
      if (b.user_id === m.from_id) continue;
      if (peer.kind !== 'private' && b.privacy_mode) {
        const replyToBot = !!m.reply_to_id && !!(await db.one('SELECT 1 FROM messages WHERE peer_id=$1 AND id=$2 AND from_id=$3', [peer.id, m.reply_to_id, b.user_id]));
        const mentioned = !!b.username && m.text.includes(`@${b.username}`);
        if (!m.text.startsWith('/') && !mentioned && !replyToBot) continue;
      }
      const chatId = peer.kind === 'private' ? m.from_id : peer.id;
      await this.enqueue(b.user_id, {
        message: { message_id: m.id, from: { id: m.from_id }, chat: { id: chatId, type: peer.kind }, date: Math.floor(+new Date(m.date) / 1000), text: m.text },
      });
    }
  }

  /** Long polling; confirms (deletes) updates below offset. Not allowed while a webhook is set. */
  async getUpdates(botId: number, offset = 0, limit = 100): Promise<unknown[]> {
    const { db } = this.ctx;
    const b = (await db.one('SELECT webhook_url FROM bots WHERE user_id=$1', [botId]))!;
    if (b.webhook_url) fail('WEBHOOK_ACTIVE', "can't use getUpdates while webhook is active");
    if (offset) await db.all('DELETE FROM bot_updates WHERE bot_id=$1 AND update_id < $2', [botId, offset]);
    // LST enqueue: undelivered updates are kept for getUpdates for 24 h.
    await db.all('DELETE FROM bot_updates WHERE bot_id=$1 AND created_at < $2', [botId, new Date(+this.ctx.clock.now() - 86400e3)]);
    const rows = await db.all('SELECT payload FROM bot_updates WHERE bot_id=$1 ORDER BY update_id LIMIT $2', [botId, Math.min(limit, 100)]);
    return rows.map((r) => r.payload);
  }

  /** LST setWebhook: HTTPS on port 443, 80, 88 or 8443; optional secret sent as X-Telegram-Bot-Api-Secret-Token. Empty url removes it. */
  async setWebhook(botId: number, url: string, secret?: string): Promise<void> {
    if (url) {
      let u: URL | undefined;
      try { u = new URL(url); } catch { fail('BAD_WEBHOOK', 'invalid URL'); }
      const port = Number(u!.port || 443);
      if (u!.protocol !== 'https:' || !(LIMITS.webhookPorts as readonly number[]).includes(port)) fail('BAD_WEBHOOK', 'HTTPS on port 443, 80, 88 or 8443 only');
    }
    if (secret && !/^[A-Za-z0-9_-]{1,256}$/.test(secret)) fail('SECRET_TOKEN_INVALID');
    await this.ctx.db.all('UPDATE bots SET webhook_url=$2, webhook_secret=$3 WHERE user_id=$1', [botId, url || null, secret ?? null]);
  }

  /** LST deliver: in order; after a failure the update is retried after 2^attempt s, and dropped after 5 failed attempts. */
  private readonly inflight = new Map<number, Promise<number>>();

  /** Delivers pending updates to the webhook; calls for the same bot run one after another, so none is sent twice. */
  dispatch(botId: number): Promise<number> {
    const next = (this.inflight.get(botId) ?? Promise.resolve(0)).catch(() => 0).then(() => this.dispatchNow(botId));
    this.inflight.set(botId, next);
    next.finally(() => { if (this.inflight.get(botId) === next) this.inflight.delete(botId); }).catch(() => {});
    return next;
  }

  private async dispatchNow(botId: number): Promise<number> {
    const { db, gw } = this.ctx;
    const b = await db.one('SELECT webhook_url, webhook_secret FROM bots WHERE user_id=$1', [botId]);
    if (!b?.webhook_url) return 0;
    const pending = await db.all('SELECT * FROM bot_updates WHERE bot_id=$1 AND NOT delivered ORDER BY update_id', [botId]);
    let sent = 0;
    const now = this.ctx.clock.now();
    for (const u of pending) {
      if (u.next_attempt_at && new Date(u.next_attempt_at) > now) break;
      const status = await gw.http.post(b.webhook_url, u.payload, b.webhook_secret ? { 'X-Telegram-Bot-Api-Secret-Token': b.webhook_secret } : {});
      if (status >= 200 && status < 300) {
        await db.all('DELETE FROM bot_updates WHERE bot_id=$1 AND update_id=$2', [botId, u.update_id]);
        sent++;
        continue;
      }
      const r = (await db.one(
        `UPDATE bot_updates SET attempts=attempts+1, next_attempt_at=$3::timestamptz + power(2, attempts+1) * interval '1 second' WHERE bot_id=$1 AND update_id=$2 RETURNING attempts`,
        [botId, u.update_id, now],
      ))!;
      if (r.attempts >= LIMITS.webhookMaxAttempts) await db.all('DELETE FROM bot_updates WHERE bot_id=$1 AND update_id=$2', [botId, u.update_id]);
      break;
    }
    return sent;
  }

  /** Job: retry pending webhook deliveries. */
  async retryWebhooks(): Promise<void> {
    const bots = await this.ctx.db.all('SELECT DISTINCT b.user_id FROM bots b JOIN bot_updates u ON u.bot_id=b.user_id WHERE b.webhook_url IS NOT NULL');
    for (const b of bots) await this.dispatch(b.user_id);
  }

  async setCommands(botId: number, commands: { command: string; description: string }[], scope = 'default'): Promise<void> {
    if (commands.length > 100) fail('BOT_COMMANDS_TOO_MUCH');
    for (const c of commands) {
      if (!/^[a-z0-9_]{1,32}$/.test(c.command)) fail('BOT_COMMAND_INVALID');
      if (!c.description || c.description.length > 256) fail('BOT_COMMAND_DESCRIPTION_INVALID');
    }
    await this.ctx.db.all('UPDATE bots SET commands = commands || jsonb_build_object($2::text, $3::text::jsonb) WHERE user_id=$1', [botId, scope, J(commands)]);
  }

  async getCommands(botId: number, scope = 'default'): Promise<unknown[]> {
    const b = await this.ctx.db.one('SELECT commands FROM bots WHERE user_id=$1', [botId]);
    return b?.commands?.[scope] ?? [];
  }

  async setPrivacyMode(ownerId: number, botId: number, on: boolean): Promise<void> {
    const r = await this.ctx.db.all('UPDATE bots SET privacy_mode=$3 WHERE user_id=$1 AND owner_id=$2 RETURNING user_id', [botId, ownerId, on]);
    if (!r.length) fail('BOT_INVALID');
  }

  /** User pressed an inline keyboard button: callback_query update to the bot that sent the message. */
  async pressButton(uid: number, peerId: number, msgId: number, data: string): Promise<string> {
    const peer = await this.msgs.readable(uid, peerId);
    const m = (await this.msgs.get(peer.id, msgId)) ?? fail('MESSAGE_ID_INVALID');
    const botId: number = m.via_bot_id ?? m.from_id;
    const markup = JSON.stringify(m.reply_markup ?? {});
    if (!(await this.ctx.db.one('SELECT 1 FROM bots WHERE user_id=$1', [botId])) || !markup.includes(JSON.stringify(data))) fail('DATA_INVALID');
    const queryId = randomBytes(8).toString('hex');
    await this.enqueue(botId, { callback_query: { id: queryId, from: { id: uid }, message: { message_id: msgId, chat: { id: peer.kind === 'private' ? uid : peer.id } }, data } });
    return queryId;
  }

  async answerCallbackQuery(userId: number, queryId: string, text?: string, showAlert = false): Promise<void> {
    if (text && text.length > 200) fail('MESSAGE_TOO_LONG');
    this.ctx.bus.publish(userId, { type: 'callbackAnswer', queryId, text, showAlert });
  }

  async inlineQuery(uid: number, botUsername: string, query: string): Promise<string> {
    const r = (await this.ctx.db.one('SELECT b.user_id FROM usernames u JOIN bots b ON b.user_id=u.peer_id WHERE u.username=$1', [botUsername.toLowerCase()])) ?? fail('BOT_INVALID');
    const queryId = randomBytes(8).toString('hex');
    await this.enqueue(r.user_id, { inline_query: { id: queryId, from: { id: uid }, query } });
    return queryId;
  }

  async answerInlineQuery(queryId: string, results: unknown[]): Promise<void> {
    if (results.length > 50) fail('RESULTS_TOO_MUCH');
    this.inlineAnswers.set(queryId, results);
  }

  inlineResults(queryId: string): unknown[] {
    return this.inlineAnswers.get(queryId) ?? [];
  }

  /** Sends a chosen inline result into a chat "via @bot". */
  async sendInlineResult(uid: number, peerId: number, botId: number, text: string): Promise<Row> {
    return this.msgs.send(uid, peerId, { text, viaBot: botId });
  }

  /**
   * Mini App initData validation (Telegram algorithm): secret = HMAC_SHA256(key "WebAppData", bot token);
   * hash = hex HMAC_SHA256(secret, sorted "key=value" lines without hash); auth_date at most 24 h old.
   */
  validateInitData(botToken: string, initData: string): Record<string, string> {
    const params = new URLSearchParams(initData);
    const hash = params.get('hash') ?? fail('WEBAPP_DATA_INVALID');
    params.delete('hash');
    const dcs = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('\n');
    const secret = createHmac('sha256', 'WebAppData').update(botToken).digest();
    const expected = createHmac('sha256', secret).update(dcs).digest('hex');
    if (expected.length !== hash.length || !timingSafeEqual(Buffer.from(expected), Buffer.from(hash))) fail('WEBAPP_DATA_INVALID');
    const age = +this.ctx.clock.now() / 1000 - Number(params.get('auth_date'));
    if (!(age <= LIMITS.initDataMaxAgeSec)) fail('WEBAPP_DATA_EXPIRED');
    return Object.fromEntries(params);
  }

  /** Signs initData the same way the Telegram client does (used by tests and the demo). */
  static signInitData(botToken: string, fields: Record<string, string>): string {
    const dcs = Object.entries(fields).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('\n');
    const secret = createHmac('sha256', 'WebAppData').update(botToken).digest();
    return new URLSearchParams({ ...fields, hash: createHmac('sha256', secret).update(dcs).digest('hex') }).toString();
  }

  async notify(botId: number, payload: Record<string, unknown>): Promise<void> {
    await this.enqueue(botId, payload);
  }
}
