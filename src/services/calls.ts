import { createHash, randomBytes } from 'node:crypto';
import { fail } from '../domain/errors.js';
import { ADMIN, LIMITS } from '../domain/rules.js';
import type { Row } from '../infra/db.js';
import { type Ctx, access, canSee, getUser, isBlockedBy, peerById, requireRight, resolvePeer, secs } from './context.js';
import type { MessageService } from './messages.js';

const ONGOING = `('waiting','exchanging','active')`;

/** Module 7: 1:1 calls (E2E key exchange, P2P vs relay by privacy) and group calls / live streams (RTMP). */
export class CallService {
  constructor(private readonly ctx: Ctx, private readonly msgs: MessageService) {}

  private async busy(userId: number): Promise<boolean> {
    return !!(await this.ctx.db.one(`SELECT 1 FROM phone_calls WHERE state IN ${ONGOING} AND (caller_id=$1 OR callee_id=$1)`, [userId]));
  }

  /** g_a_hash = sha256(g_a): the caller commits to g_a before seeing g_b. */
  async request(caller: number, callee: number, gAHash: string, video = false): Promise<Row> {
    const { db, clock, bus } = this.ctx;
    if (caller === callee) fail('USER_ID_INVALID');
    const u = await getUser(this.ctx, callee);
    if (u.is_bot) fail('USER_IS_BOT');
    if (await isBlockedBy(this.ctx, callee, caller)) fail('USER_IS_BLOCKED');
    if (!(await canSee(this.ctx, caller, callee, 'calls'))) fail('USER_PRIVACY_RESTRICTED');
    if ((await this.busy(callee)) || (await this.busy(caller))) fail('USER_BUSY');
    const p2p = (await canSee(this.ctx, caller, callee, 'p2p')) && (await canSee(this.ctx, callee, caller, 'p2p'));
    const c = (await db.one(
      `INSERT INTO phone_calls (caller_id, callee_id, video, state, g_a_hash, created_at, p2p_allowed) VALUES ($1,$2,$3,'waiting',$4,$5,$6) RETURNING *`,
      [caller, callee, video, gAHash, clock.now(), p2p],
    ))!;
    bus.publish(callee, { type: 'phoneCallRequested', callId: c.id, from: caller, video }, true);
    return c;
  }

  async accept(callee: number, callId: number, gB: string): Promise<Row> {
    const c = (await this.ctx.db.one('SELECT * FROM phone_calls WHERE id=$1', [callId])) ?? fail('CALL_PEER_INVALID');
    if (c.callee_id !== callee) fail('CALL_PEER_INVALID');
    if (c.state !== 'waiting') fail('CALL_ALREADY_ACCEPTED');
    const r = (await this.ctx.db.one(`UPDATE phone_calls SET state='exchanging' WHERE id=$1 RETURNING *`, [callId]))!;
    this.ctx.bus.publish(c.caller_id, { type: 'phoneCallAccepted', callId, gB });
    return r;
  }

  async confirm(caller: number, callId: number, gA: string, keyFingerprint: string): Promise<{ call: Row; connection: 'p2p' | 'relay' }> {
    const { db, clock, bus } = this.ctx;
    const c = (await db.one('SELECT * FROM phone_calls WHERE id=$1', [callId])) ?? fail('CALL_PEER_INVALID');
    if (c.caller_id !== caller || c.state !== 'exchanging') fail('CALL_PEER_INVALID');
    if (createHash('sha256').update(gA).digest('hex') !== c.g_a_hash) fail('CALL_PROTOCOL_HASH_INVALID');
    const call = (await db.one(`UPDATE phone_calls SET state='active', started_at=$2 WHERE id=$1 RETURNING *`, [callId, clock.now()]))!;
    const connection = c.p2p_allowed ? 'p2p' : 'relay';
    bus.publish(c.callee_id, { type: 'phoneCallConfirmed', callId, gA, keyFingerprint, connection });
    return { call, connection };
  }

  async discard(uid: number, callId: number, reason: 'missed' | 'busy' | 'hangup' | 'disconnect' = 'hangup'): Promise<Row> {
    const { db, clock, bus } = this.ctx;
    const c = (await db.one('SELECT * FROM phone_calls WHERE id=$1', [callId])) ?? fail('CALL_PEER_INVALID');
    if (c.caller_id !== uid && c.callee_id !== uid) fail('CALL_PEER_INVALID');
    if (c.state === 'discarded') fail('CALL_ALREADY_DECLINED');
    const duration = c.started_at ? Math.round(secs(clock.now(), new Date(c.started_at))) : 0;
    const finalReason = c.state === 'waiting' && reason === 'hangup' ? (uid === c.caller_id ? 'missed' : 'busy') : reason;
    const r = (await db.one(`UPDATE phone_calls SET state='discarded', reason=$2, duration=$3 WHERE id=$1 RETURNING *`, [callId, finalReason, duration]))!;
    bus.publish(uid === c.caller_id ? c.callee_id : c.caller_id, { type: 'phoneCallDiscarded', callId, reason: finalReason });
    const peer = await resolvePeer(this.ctx, c.caller_id, c.callee_id);
    await this.msgs.insert(peer, c.caller_id, { action: { type: 'phoneCall', reason: finalReason, duration, video: c.video }, auto: true }, '');
    return r;
  }

  /** Clients send a heartbeat while an active call has media; SST: connection lost 30 s ends the call. */
  async heartbeat(uid: number, callId: number): Promise<void> {
    const r = await this.ctx.db.one(`UPDATE phone_calls SET last_heartbeat=$3 WHERE id=$1 AND (caller_id=$2 OR callee_id=$2) AND state='active' RETURNING id`, [callId, uid, this.ctx.clock.now()]);
    if (!r) fail('CALL_PEER_INVALID');
  }

  /** Job (SST Phone call): ringing longer than 45 s becomes missed; an active call with no heartbeat for 30 s is discarded. */
  async expireRinging(): Promise<number> {
    const now = +this.ctx.clock.now();
    const rows = await this.ctx.db.all(`SELECT id, caller_id FROM phone_calls WHERE state='waiting' AND created_at < $1`, [new Date(now - LIMITS.callRingSec * 1000)]);
    for (const r of rows) await this.discard(r.caller_id, r.id, 'missed');
    const lost = await this.ctx.db.all(`SELECT id, caller_id FROM phone_calls WHERE state='active' AND coalesce(last_heartbeat, started_at) < $1`, [new Date(now - 30e3)]);
    for (const r of lost) await this.discard(r.caller_id, r.id, 'disconnect');
    return rows.length + lost.length;
  }

  // ---- Group calls and live streams ----
  async createGroupCall(actor: number, peerId: number, o: { title?: string; rtmp?: boolean; scheduleDate?: Date; joinMuted?: boolean } = {}): Promise<Row> {
    const peer = await resolvePeer(this.ctx, actor, peerId);
    if (peer.kind === 'private') fail('PEER_ID_INVALID');
    await requireRight(this.ctx, peer, actor, ADMIN.MANAGE_CALL);
    if (await this.ctx.db.one('SELECT 1 FROM group_calls WHERE peer_id=$1 AND active', [peer.id])) fail('GROUPCALL_ALREADY_STARTED');
    if (o.scheduleDate && o.scheduleDate <= this.ctx.clock.now()) fail('SCHEDULE_DATE_INVALID');
    return (await this.ctx.db.one(
      'INSERT INTO group_calls (peer_id, title, rtmp, stream_key, schedule_date, join_muted) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *',
      [peer.id, o.title ?? null, !!o.rtmp, o.rtmp ? randomBytes(16).toString('hex') : null, o.scheduleDate ?? null, !!o.joinMuted],
    ))!;
  }

  private async groupCall(callId: number): Promise<Row> {
    const c = await this.ctx.db.one('SELECT * FROM group_calls WHERE id=$1 AND active', [callId]);
    return c ?? fail('GROUPCALL_INVALID');
  }

  async joinGroupCall(uid: number, callId: number, o: { muted?: boolean; video?: boolean } = {}): Promise<Row> {
    const c = await this.groupCall(callId);
    const peer = (await peerById(this.ctx, c.peer_id))!;
    const a = await access(this.ctx, peer, uid);
    if (!a.member) fail('GROUPCALL_FORBIDDEN');
    const muted = (c.join_muted && !(a.adminRights & ADMIN.MANAGE_CALL)) || !!o.muted;
    // LST join: video is limited to the first 1000 video participants; later joiners get audio only.
    const v = await this.ctx.db.one('SELECT count(*)::int AS n FROM group_call_participants WHERE call_id=$1 AND video AND user_id<>$2', [callId, uid]);
    const video = !!o.video && v!.n < LIMITS.groupCallVideo;
    const r = (await this.ctx.db.one(
      'INSERT INTO group_call_participants (call_id, user_id, muted, video) VALUES ($1,$2,$3,$4) ON CONFLICT (call_id, user_id) DO UPDATE SET muted=$3, video=$4 RETURNING *',
      [callId, uid, muted, video],
    ))!;
    await this.recountGroupCall(callId);
    return r;
  }

  private async recountGroupCall(callId: number): Promise<void> {
    await this.ctx.db.all('UPDATE group_calls SET participants=(SELECT count(*) FROM group_call_participants WHERE call_id=$1) WHERE id=$1', [callId]);
  }

  /** LST present: screen sharing is a second ("presentation") video track of a participant. */
  async present(uid: number, callId: number, on = true): Promise<Row> {
    await this.groupCall(callId);
    const r = await this.ctx.db.one('UPDATE group_call_participants SET presenting=$3 WHERE call_id=$1 AND user_id=$2 RETURNING *', [callId, uid, on]);
    return r ?? fail('GROUPCALL_JOIN_MISSING');
  }

  /** LST getUrl: RTMP URL and a fresh stream key for an encoder such as OBS; needs MANAGE_CALL. */
  async getRtmpUrl(actor: number, peerId: number, revoke = false): Promise<{ url: string; key: string }> {
    const peer = await resolvePeer(this.ctx, actor, peerId);
    if (peer.kind === 'private') fail('PEER_ID_INVALID');
    await requireRight(this.ctx, peer, actor, ADMIN.MANAGE_CALL);
    const url = process.env.RTMP_URL ?? 'rtmps://localhost:1935/s/';
    const cur = await this.ctx.db.one('SELECT * FROM group_calls WHERE peer_id=$1 AND active', [peer.id]);
    if (cur?.stream_key && !revoke) return { url, key: cur.stream_key };
    const key = randomBytes(16).toString('hex');
    if (cur) await this.ctx.db.all('UPDATE group_calls SET rtmp=true, stream_key=$2 WHERE id=$1', [cur.id, key]);
    else await this.ctx.db.all('INSERT INTO group_calls (peer_id, rtmp, stream_key) VALUES ($1,true,$2)', [peer.id, key]);
    return { url, key };
  }

  /** Anyone may mute themselves; unmuting in a join-muted call or muting others needs MANAGE_CALL. */
  async setMuted(actor: number, callId: number, userId: number, muted: boolean): Promise<void> {
    const c = await this.groupCall(callId);
    const peer = (await peerById(this.ctx, c.peer_id))!;
    const a = await access(this.ctx, peer, actor);
    const manager = !!(a.adminRights & ADMIN.MANAGE_CALL);
    if (actor !== userId && !manager) fail('GROUPCALL_FORBIDDEN');
    if (actor === userId && !muted && c.join_muted && !manager) fail('GROUPCALL_FORBIDDEN');
    await this.ctx.db.all('UPDATE group_call_participants SET muted=$3 WHERE call_id=$1 AND user_id=$2', [callId, userId, muted]);
  }

  async leaveGroupCall(uid: number, callId: number): Promise<void> {
    await this.ctx.db.all('DELETE FROM group_call_participants WHERE call_id=$1 AND user_id=$2', [callId, uid]);
    await this.recountGroupCall(callId);
  }

  async endGroupCall(actor: number, callId: number): Promise<void> {
    const c = await this.groupCall(callId);
    await requireRight(this.ctx, (await peerById(this.ctx, c.peer_id))!, actor, ADMIN.MANAGE_CALL);
    await this.ctx.db.all('UPDATE group_calls SET active=false, live=false WHERE id=$1', [callId]);
    await this.ctx.db.all('DELETE FROM group_call_participants WHERE call_id=$1', [callId]);
  }

  /** RTMP ingest: an encoder (e.g. OBS) authenticates with the stream key. */
  async rtmpIngest(streamKey: string): Promise<Row> {
    const r = await this.ctx.db.one('UPDATE group_calls SET live=true WHERE stream_key=$1 AND active RETURNING *', [streamKey]);
    return r ?? fail('STREAM_KEY_INVALID');
  }

  async groupCallParticipants(callId: number): Promise<Row[]> {
    return this.ctx.db.all('SELECT * FROM group_call_participants WHERE call_id=$1', [callId]);
  }
}
