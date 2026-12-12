import type { Db, Row } from '../infra/db.js';
import type { Clock } from '../infra/clock.js';
import type { UpdateBus } from '../infra/bus.js';
import type { Gateways } from '../infra/gateways.js';
import { fail } from '../domain/errors.js';
import { ADMIN } from '../domain/rules.js';

/** A conversation: private chat (row has user_a/user_b), basic group (chats) or channel/supergroup (channels). */
export type Peer = { kind: 'private' | 'chat' | 'channel'; id: number; ttl: number; row: Row };
export type MessageHook = (m: Row, peer: Peer, recipients: number[]) => Promise<void>;
export interface Ctx { db: Db; clock: Clock; bus: UpdateBus; gw: Gateways; hooks: { onMessage: MessageHook[] } }

export interface Access { member: boolean; role: string | null; creator: boolean; admin: boolean; adminRights: number; banned: number; row?: Row }

/** JSON and BIGINT[] parameters are passed as text and cast in SQL, so pg and PGlite behave the same. */
export const J = (v: unknown): string => JSON.stringify(v);
export const A = (v: number[]): string => `{${v.join(',')}}`;
export const secs = (a: Date, b: Date): number => (+a - +b) / 1000;

export async function getUser(ctx: Ctx, id: number): Promise<Row> {
  return (await ctx.db.one('SELECT * FROM users WHERE id=$1', [id])) ?? fail('USER_ID_INVALID');
}

export async function isPremium(ctx: Ctx, id: number): Promise<boolean> {
  const u = await ctx.db.one('SELECT premium_until FROM users WHERE id=$1', [id]);
  return !!u?.premium_until && new Date(u.premium_until) > ctx.clock.now();
}

export async function isContact(ctx: Ctx, owner: number, other: number): Promise<boolean> {
  return !!(await ctx.db.one('SELECT 1 FROM contacts WHERE user_id=$1 AND contact_id=$2', [owner, other]));
}

export async function isBlockedBy(ctx: Ctx, blocker: number, target: number): Promise<boolean> {
  return !!(await ctx.db.one('SELECT 1 FROM blocks WHERE user_id=$1 AND blocked_id=$2', [blocker, target]));
}

const DEFAULT_PRIVACY: Record<string, string> = { phone: 'contacts' };

/** Privacy rule evaluation: blocked first, then never list, always list, base (everybody / contacts / nobody). */
export async function canSee(ctx: Ctx, viewer: number, owner: number, key: string): Promise<boolean> {
  if (viewer === owner) return true;
  if (await isBlockedBy(ctx, owner, viewer)) return false;
  const r = await ctx.db.one('SELECT * FROM privacy_rules WHERE user_id=$1 AND key=$2', [owner, key]);
  if (r?.never_ids.includes(viewer)) return false;
  if (r?.always_ids.includes(viewer)) return true;
  const base = r?.base ?? DEFAULT_PRIVACY[key] ?? 'everybody';
  return base === 'everybody' || (base === 'contacts' && (await isContact(ctx, owner, viewer)));
}

export async function peerById(ctx: Ctx, id: number): Promise<Peer | undefined> {
  for (const [kind, table] of [['private', 'private_chats'], ['chat', 'chats'], ['channel', 'channels']] as const) {
    const row = await ctx.db.one(`SELECT * FROM ${table} WHERE id=$1`, [id]);
    if (row) return { kind, id, ttl: row.ttl_period, row };
  }
  return undefined;
}

/** A user id resolves to the private chat with that user (created on first use). */
export async function resolvePeer(ctx: Ctx, me: number, peerId: number): Promise<Peer> {
  const u = await ctx.db.one('SELECT id FROM users WHERE id=$1', [peerId]);
  if (u) {
    const [a, b] = me <= peerId ? [me, peerId] : [peerId, me];
    await ctx.db.all('INSERT INTO private_chats (user_a, user_b) VALUES ($1,$2) ON CONFLICT DO NOTHING', [a, b]);
    const row = (await ctx.db.one('SELECT * FROM private_chats WHERE user_a=$1 AND user_b=$2', [a, b]))!;
    return { kind: 'private', id: row.id, ttl: row.ttl_period, row };
  }
  const p = (await peerById(ctx, peerId)) ?? fail('PEER_ID_INVALID');
  if (p.kind === 'private' && p.row.user_a !== me && p.row.user_b !== me) fail('PEER_ID_INVALID');
  return p;
}

export const otherUser = (peer: Peer, me: number): number => (peer.row.user_a === me ? peer.row.user_b : peer.row.user_a);

/** Effective role and rights; expired restrictions and bans are ignored. */
export async function access(ctx: Ctx, peer: Peer, uid: number): Promise<Access> {
  if (peer.kind === 'private') {
    const m = peer.row.user_a === uid || peer.row.user_b === uid;
    return { member: m, role: m ? 'member' : null, creator: false, admin: false, adminRights: 0, banned: 0 };
  }
  const row = await ctx.db.one('SELECT * FROM participants WHERE peer_id=$1 AND user_id=$2', [peer.id, uid]);
  let role: string | null = row?.role ?? null;
  const expired = !!row?.banned_until && new Date(row.banned_until) <= ctx.clock.now();
  if (expired && role === 'restricted') role = 'member';
  if (expired && role === 'banned') role = null;
  const creator = role === 'creator';
  const admin = creator || role === 'admin';
  const member = !!role && ['creator', 'admin', 'member', 'restricted'].includes(role);
  const banned = admin ? 0 : (role === 'restricted' ? row!.banned_rights : 0) | (peer.row.default_banned_rights ?? 0);
  return { member, role, creator, admin, adminRights: creator ? ADMIN.ALL : admin ? row!.admin_rights : 0, banned, row };
}

export async function requireRight(ctx: Ctx, peer: Peer, uid: number, right: number): Promise<Access> {
  const a = await access(ctx, peer, uid);
  if (!a.creator && !(a.adminRights & right)) fail('CHAT_ADMIN_REQUIRED');
  return a;
}

export async function members(ctx: Ctx, peer: Peer): Promise<number[]> {
  if (peer.kind === 'private') return [...new Set<number>([peer.row.user_a, peer.row.user_b])];
  const rows = await ctx.db.all(`SELECT user_id FROM participants WHERE peer_id=$1 AND role IN ('creator','admin','member','restricted')`, [peer.id]);
  return rows.map((r) => r.user_id);
}

export async function adminLog(ctx: Ctx, peerId: number, adminId: number, action: string, payload: unknown = {}): Promise<void> {
  await ctx.db.all('INSERT INTO admin_log (peer_id, admin_id, action, payload, date) VALUES ($1,$2,$3,$4::text::jsonb,$5)', [peerId, adminId, action, J(payload), ctx.clock.now()]);
}
