import { randomBytes } from 'node:crypto';
import { fail } from '../domain/errors.js';
import { ADMIN, FILTER, LIMITS, pick } from '../domain/rules.js';
import type { Row } from '../infra/db.js';
import { type Ctx, A, access, isPremium, peerById } from './context.js';
import type { GroupService } from './groups.js';

export interface FilterInput { id: number; title: string; emoticon?: string; flags?: number; include?: number[]; exclude?: number[]; pinned?: number[] }

/** Module 8: chat list, folders (dialog filters), pinning, archive, mute, shareable folder links (chatlists). */
export class FolderService {
  constructor(private readonly ctx: Ctx, private readonly groups: GroupService) {}

  async dialogs(uid: number, folderId = 0): Promise<Row[]> {
    return this.ctx.db.all('SELECT * FROM dialogs WHERE user_id=$1 AND folder_id=$2 ORDER BY pinned DESC, last_message_at DESC NULLS LAST', [uid, folderId]);
  }

  /** LST updateFilter: folders 10 free / 30 Premium; included+pinned chats: 100 / 200. Title length and id range are schema CHECKs. */
  async saveFilter(uid: number, f: FilterInput): Promise<Row> {
    const { db } = this.ctx;
    const premium = await isPremium(this.ctx, uid);
    const exists = await db.one('SELECT 1 FROM dialog_filters WHERE user_id=$1 AND id=$2', [uid, f.id]);
    if (!exists) {
      const n = (await db.one('SELECT count(*)::int AS n FROM dialog_filters WHERE user_id=$1', [uid]))!.n;
      if (n >= pick(premium, LIMITS.folders)) fail('DIALOG_FILTERS_TOO_MUCH');
    }
    const include = f.include ?? [];
    const pinned = f.pinned ?? [];
    if (include.length + pinned.length > pick(premium, LIMITS.folderPeers)) fail('CHATLIST_INCLUDE_INVALID');
    if (!include.length && !pinned.length && !(f.flags ?? 0)) fail('FILTER_INCLUDE_EMPTY');
    const saved = (await db.one(
      `INSERT INTO dialog_filters (user_id, id, title, emoticon, flags, include_peers, exclude_peers, pinned_peers)
       VALUES ($1,$2,$3,$4,$5,$6::text::bigint[],$7::text::bigint[],$8::text::bigint[])
       ON CONFLICT (user_id, id) DO UPDATE SET title=$3, emoticon=$4, flags=$5, include_peers=$6::text::bigint[],
         exclude_peers=$7::text::bigint[], pinned_peers=$8::text::bigint[] RETURNING *`,
      [uid, f.id, f.title, f.emoticon ?? null, f.flags ?? 0, A(include), A(f.exclude ?? []), A(pinned)],
    ))!;
    this.ctx.bus.publish(uid, { type: 'dialogFilter', id: f.id, filter: saved });
    return saved;
  }

  async deleteFilter(uid: number, id: number): Promise<void> {
    await this.ctx.db.all('DELETE FROM dialog_filters WHERE user_id=$1 AND id=$2', [uid, id]);
  }

  async filters(uid: number): Promise<Row[]> {
    return this.ctx.db.all('SELECT * FROM dialog_filters WHERE user_id=$1 ORDER BY id', [uid]);
  }

  /** Dialogs matching a folder: pinned + included + flag categories, minus excluded chats and exclude-flags. */
  async dialogsInFilter(uid: number, filterId: number): Promise<Row[]> {
    const { db, clock } = this.ctx;
    const f = (await db.one('SELECT * FROM dialog_filters WHERE user_id=$1 AND id=$2', [uid, filterId])) ?? fail('FILTER_ID_INVALID');
    const all = await db.all('SELECT * FROM dialogs WHERE user_id=$1 ORDER BY last_message_at DESC NULLS LAST', [uid]);
    const out: Row[] = [];
    for (const d of all) {
      if (f.exclude_peers.includes(d.peer_id)) continue;
      let match: boolean = f.include_peers.includes(d.peer_id) || f.pinned_peers.includes(d.peer_id);
      if (!match && f.flags) {
        const p = await peerById(this.ctx, d.peer_id);
        if (p?.kind === 'private') {
          const other = p.row.user_a === uid ? p.row.user_b : p.row.user_a;
          const u = await db.one('SELECT is_bot FROM users WHERE id=$1', [other]);
          const contact = !!(await db.one('SELECT 1 FROM contacts WHERE user_id=$1 AND contact_id=$2', [uid, other]));
          match = u?.is_bot ? !!(f.flags & FILTER.BOTS) : contact ? !!(f.flags & FILTER.CONTACTS) : !!(f.flags & FILTER.NON_CONTACTS);
        } else if (p) {
          const broadcast = p.kind === 'channel' && p.row.broadcast;
          match = broadcast ? !!(f.flags & FILTER.BROADCASTS) : !!(f.flags & FILTER.GROUPS);
        }
        if (match && f.flags & FILTER.EXCLUDE_MUTED && d.muted_until && new Date(d.muted_until) > clock.now()) match = false;
        if (match && f.flags & FILTER.EXCLUDE_READ && d.unread_count === 0) match = false;
        if (match && f.flags & FILTER.EXCLUDE_ARCHIVED && d.folder_id === 1) match = false;
      }
      if (match) out.push(d);
    }
    return out.sort((a, b) => Number(f.pinned_peers.includes(b.peer_id)) - Number(f.pinned_peers.includes(a.peer_id)));
  }

  /** Pinned chats per list: 5 free / 10 Premium. */
  async pin(uid: number, peerId: number, pinned: boolean): Promise<void> {
    const { db } = this.ctx;
    const d = (await db.one('SELECT * FROM dialogs WHERE user_id=$1 AND peer_id=$2', [uid, peerId])) ?? fail('PEER_ID_INVALID');
    if (pinned && !d.pinned) {
      const n = (await db.one('SELECT count(*)::int AS n FROM dialogs WHERE user_id=$1 AND folder_id=$2 AND pinned', [uid, d.folder_id]))!.n;
      if (n >= pick(await isPremium(this.ctx, uid), LIMITS.pinnedDialogs)) fail('PINNED_DIALOGS_TOO_MUCH');
    }
    await db.all('UPDATE dialogs SET pinned=$3 WHERE user_id=$1 AND peer_id=$2', [uid, peerId, pinned]);
  }

  async archive(uid: number, peerId: number, archived: boolean): Promise<void> {
    const r = await this.ctx.db.all('UPDATE dialogs SET folder_id=$3, pinned=false WHERE user_id=$1 AND peer_id=$2 RETURNING peer_id', [uid, peerId, archived ? 1 : 0]);
    if (!r.length) fail('PEER_ID_INVALID');
  }

  async mute(uid: number, peerId: number, until: Date | null): Promise<void> {
    const r = await this.ctx.db.all('UPDATE dialogs SET muted_until=$3 WHERE user_id=$1 AND peer_id=$2 RETURNING peer_id', [uid, peerId, until]);
    if (!r.length) fail('PEER_ID_INVALID');
  }

  /** Shareable folder link: only groups/channels where the sharer can invite. */
  async exportChatlist(uid: number, filterId: number): Promise<Row> {
    const { db } = this.ctx;
    const f = (await db.one('SELECT * FROM dialog_filters WHERE user_id=$1 AND id=$2', [uid, filterId])) ?? fail('FILTER_ID_INVALID');
    const peers: number[] = [...new Set<number>([...f.pinned_peers, ...f.include_peers])];
    if (!peers.length) fail('CHATLISTS_PEERS_EMPTY');
    for (const id of peers) {
      const p = await peerById(this.ctx, id);
      if (!p || p.kind === 'private') fail('PEERS_INVALID', 'only groups and channels can be shared');
      if (!((await access(this.ctx, p!, uid)).adminRights & ADMIN.INVITE)) fail('PEERS_INVALID', 'you cannot invite users to one of the chats');
    }
    const slug = randomBytes(9).toString('base64url');
    return (await db.one('INSERT INTO chatlist_invites VALUES ($1,$2,$3,$4,$5::text::bigint[]) RETURNING *', [slug, uid, filterId, f.title, A(peers)]))!;
  }

  /** Joining a chatlist joins every chat in it and adds the folder. */
  async joinChatlist(uid: number, slug: string): Promise<{ filter: Row; joined: number[] }> {
    const { db } = this.ctx;
    const inv = (await db.one('SELECT * FROM chatlist_invites WHERE slug=$1', [slug])) ?? fail('INVITE_SLUG_EXPIRED');
    const joined: number[] = [];
    for (const id of inv.peers as number[]) {
      const p = (await peerById(this.ctx, id))!;
      if ((await access(this.ctx, p, uid)).member) continue;
      const link = (await this.groups.exportInvite(inv.user_id, id)).link;
      await this.groups.join(uid, { link });
      joined.push(id);
    }
    const used = new Set((await db.all('SELECT id FROM dialog_filters WHERE user_id=$1', [uid])).map((r) => r.id));
    let id = 2;
    while (used.has(id)) id++;
    const filter = await this.saveFilter(uid, { id, title: inv.title, include: inv.peers });
    return { filter, joined };
  }
}
