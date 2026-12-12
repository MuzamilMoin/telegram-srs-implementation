import { getDiffieHellman } from 'node:crypto';
import { fail } from '../domain/errors.js';
import { LIMITS } from '../domain/rules.js';
import type { Row } from '../infra/db.js';
import { type Ctx, canSee, getUser, isBlockedBy, secs } from './context.js';

/** 2048-bit safe prime p (RFC 3526 group 14); g^a and g^b are hex and must satisfy 1 < g_x < p-1. */
const P = BigInt('0x' + getDiffieHellman('modp14').getPrime('hex'));
export const validDh = (hex: string): boolean => {
  if (!/^[0-9a-f]{1,512}$/i.test(hex)) return false;
  const v = BigInt('0x' + hex);
  return v > 1n && v < P - 1n;
};

/**
 * Module 6: secret chats. End-to-end encrypted on the clients (DH key exchange); the server only relays
 * g_a/g_b and opaque ciphertext, and each secret chat is bound to exactly one device per side.
 */
export class SecretChatService {
  constructor(private readonly ctx: Ctx) {}

  async request(uid: number, device: string, peerUserId: number, gA: string): Promise<Row> {
    if (uid === peerUserId) fail('USER_ID_INVALID');
    const peer = await getUser(this.ctx, peerUserId);
    if (peer.is_bot) fail('USER_ID_INVALID');
    if (await isBlockedBy(this.ctx, peerUserId, uid)) fail('USER_IS_BLOCKED');
    if (!(await canSee(this.ctx, uid, peerUserId, 'messages'))) fail('USER_PRIVACY_RESTRICTED');
    if (!validDh(gA)) fail('DH_G_A_INVALID');
    const c = (await this.ctx.db.one(
      `INSERT INTO secret_chats (admin_id, participant_id, admin_device, state, g_a) VALUES ($1,$2,$3,'requested',$4) RETURNING *`,
      [uid, peerUserId, device, gA],
    ))!;
    this.ctx.bus.publish(peerUserId, { type: 'encryption', chatId: c.id, state: 'requested', from: uid, gA }, true);
    return c;
  }

  async accept(uid: number, device: string, chatId: number, gB: string, keyFingerprint: string): Promise<Row> {
    const c = (await this.ctx.db.one('SELECT * FROM secret_chats WHERE id=$1', [chatId])) ?? fail('ENCRYPTION_ID_INVALID');
    if (c.participant_id !== uid) fail('ENCRYPTION_ID_INVALID');
    if (c.state !== 'requested') fail('ENCRYPTION_ALREADY_ACCEPTED');
    if (!validDh(gB)) fail('DH_G_B_INVALID');
    const r = (await this.ctx.db.one(
      `UPDATE secret_chats SET state='ready', participant_device=$2, g_b=$3, key_fingerprint=$4, keyed_at=$5 WHERE id=$1 RETURNING *`,
      [chatId, device, gB, keyFingerprint, this.ctx.clock.now()],
    ))!;
    this.ctx.bus.publish(c.admin_id, { type: 'encryption', chatId, state: 'ready', gB, keyFingerprint });
    return r;
  }

  private async side(uid: number, device: string, chatId: number): Promise<{ chat: Row; other: number }> {
    const c = (await this.ctx.db.one('SELECT * FROM secret_chats WHERE id=$1', [chatId])) ?? fail('ENCRYPTION_ID_INVALID');
    if (c.admin_id === uid && c.admin_device === device) return { chat: c, other: c.participant_id };
    if (c.participant_id === uid && c.participant_device === device) return { chat: c, other: c.admin_id };
    return fail('ENCRYPTION_ID_INVALID', 'secret chats are bound to the device that created or accepted them');
  }

  async send(uid: number, device: string, chatId: number, ciphertextB64: string): Promise<number> {
    return this.ctx.db.tx(async () => {
      const { chat, other } = await this.side(uid, device, chatId);
      // Rekeying keeps the old key in use until the switch, so messages still flow.
      if (chat.state !== 'ready' && chat.state !== 'rekeying') fail('ENCRYPTION_DECLINED');
      const r = (await this.ctx.db.one('INSERT INTO encrypted_queue (chat_id, recipient_id, bytes) VALUES ($1,$2,$3) RETURNING qts', [chatId, other, ciphertextB64]))!;
      const c = (await this.ctx.db.one('UPDATE secret_chats SET msg_count=msg_count+1 WHERE id=$1 RETURNING *', [chatId]))!;
      this.ctx.bus.publish(other, { type: 'newEncryptedMessage', chatId, qts: r.qts }, true);
      if (c.state === 'ready' && this.rekeyDue(c)) this.ctx.bus.publish(uid, { type: 'encryptionRekeyRequired', chatId });
      return r.qts;
    });
  }

  /** SST Ready --100 messages or 1 week--> Rekeying. */
  rekeyDue(c: Row): boolean {
    return c.msg_count >= LIMITS.rekeyMessages || (!!c.keyed_at && secs(this.ctx.clock.now(), new Date(c.keyed_at)) >= LIMITS.rekeySec);
  }

  /** Ready -> Rekeying: either device starts a new DH exchange once a rekey is due. */
  async requestRekey(uid: number, device: string, chatId: number, gA: string): Promise<Row> {
    const { chat, other } = await this.side(uid, device, chatId);
    if (chat.state !== 'ready') fail('ENCRYPTION_DECLINED');
    if (!this.rekeyDue(chat)) fail('REKEY_NOT_DUE');
    if (!validDh(gA)) fail('DH_G_A_INVALID');
    const r = (await this.ctx.db.one(`UPDATE secret_chats SET state='rekeying', rekey_g=$2 WHERE id=$1 RETURNING *`, [chatId, gA]))!;
    this.ctx.bus.publish(other, { type: 'encryptionRekey', chatId, gA, from: uid });
    return r;
  }

  /** Rekeying --done--> Ready: the other device answers with g_b; the new fingerprint replaces the old key. */
  async acceptRekey(uid: number, device: string, chatId: number, gB: string, keyFingerprint: string): Promise<Row> {
    const { chat, other } = await this.side(uid, device, chatId);
    if (chat.state !== 'rekeying') fail('ENCRYPTION_DECLINED');
    if (!validDh(gB)) fail('DH_G_B_INVALID');
    const r = (await this.ctx.db.one(
      `UPDATE secret_chats SET state='ready', key_fingerprint=$2, msg_count=0, keyed_at=$3, rekey_g=NULL WHERE id=$1 RETURNING *`,
      [chatId, keyFingerprint, this.ctx.clock.now()],
    ))!;
    this.ctx.bus.publish(other, { type: 'encryptionRekeyDone', chatId, gB, keyFingerprint });
    return r;
  }

  /** LST SecretChat.setTTL: self-destruct timer 0..604800 s, announced to the peer as a SetMessageTTL service message. */
  async setTtl(uid: number, device: string, chatId: number, seconds: number): Promise<void> {
    const { chat, other } = await this.side(uid, device, chatId);
    if (!Number.isInteger(seconds) || seconds < 0 || seconds > LIMITS.secretTtlMax) fail('TTL_PERIOD_INVALID');
    if (chat.state === 'discarded' || chat.state === 'requested') fail('ENCRYPTION_DECLINED');
    await this.ctx.db.all('UPDATE secret_chats SET ttl_seconds=$2 WHERE id=$1', [chatId, seconds]);
    this.ctx.bus.publish(other, { type: 'encryptedService', chatId, action: 'setMessageTTL', ttl: seconds }, true);
  }

  /** LST SecretChat.onScreenshot: the peer is told a screenshot was taken. */
  async screenshot(uid: number, device: string, chatId: number): Promise<void> {
    const { chat, other } = await this.side(uid, device, chatId);
    if (chat.state === 'discarded') fail('ENCRYPTION_DECLINED');
    this.ctx.bus.publish(other, { type: 'encryptedService', chatId, action: 'screenshotMessages', by: uid }, true);
  }

  async receive(uid: number, device: string, chatId: number): Promise<Row[]> {
    await this.side(uid, device, chatId);
    return this.ctx.db.all('SELECT qts, bytes FROM encrypted_queue WHERE chat_id=$1 AND recipient_id=$2 ORDER BY qts', [chatId, uid]);
  }

  /** Acknowledge received messages: the server deletes them, keeping no copy. */
  async ack(uid: number, device: string, chatId: number, maxQts: number): Promise<void> {
    await this.side(uid, device, chatId);
    await this.ctx.db.all('DELETE FROM encrypted_queue WHERE chat_id=$1 AND recipient_id=$2 AND qts<=$3', [chatId, uid, maxQts]);
  }

  async discard(uid: number, chatId: number): Promise<void> {
    const c = (await this.ctx.db.one('SELECT * FROM secret_chats WHERE id=$1', [chatId])) ?? fail('ENCRYPTION_ID_INVALID');
    if (c.admin_id !== uid && c.participant_id !== uid) fail('ENCRYPTION_ID_INVALID');
    await this.ctx.db.all(`UPDATE secret_chats SET state='discarded' WHERE id=$1`, [chatId]);
    await this.ctx.db.all('DELETE FROM encrypted_queue WHERE chat_id=$1', [chatId]);
    this.ctx.bus.publish(c.admin_id === uid ? c.participant_id : c.admin_id, { type: 'encryption', chatId, state: 'discarded' });
  }
}
