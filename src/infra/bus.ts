import type { PushGateway } from './gateways.js';

export type Update = { type: string; [k: string]: unknown };

/** UpdateBus: live updates to open WebSockets; push notification when the user has no open socket. */
export class UpdateBus {
  private readonly subs = new Map<number, Set<(u: Update) => void>>();
  readonly log: { userId: number; update: Update }[] = [];

  /** defer: db.afterCommit, so updates from a transaction that rolls back are never sent. */
  constructor(private readonly push?: PushGateway, private readonly defer: (fn: () => void) => void = (fn) => fn()) {}

  subscribe(userId: number, fn: (u: Update) => void): () => void {
    const set = this.subs.get(userId) ?? new Set();
    set.add(fn);
    this.subs.set(userId, set);
    return () => set.delete(fn);
  }

  publish(userId: number, update: Update, notify = false): void {
    this.defer(() => this.send(userId, update, notify));
  }

  private send(userId: number, update: Update, notify: boolean): void {
    this.log.push({ userId, update });
    if (this.log.length > 2000) this.log.shift();
    const set = this.subs.get(userId);
    set?.forEach((fn) => fn(update));
    if (notify && !set?.size) void this.push?.push(userId, update);
  }

  sentTo(userId: number, type?: string): Update[] {
    return this.log.filter((e) => e.userId === userId && (!type || e.update.type === type)).map((e) => e.update);
  }
}
