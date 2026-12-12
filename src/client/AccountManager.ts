/**
 * Client-side AccountManager (BR-05): the app keeps up to 3 signed-in accounts, or 4 when one of them is Premium.
 * Each account keeps its own server session token; switching only changes which token the app sends.
 */
export interface StoredAccount { userId: number; token: string; premium: boolean }
export class AccountError extends Error {
  constructor(readonly code: 'ACCOUNTS_TOO_MUCH' | 'ACCOUNT_NOT_FOUND' | 'ACCOUNT_ALREADY_ADDED') { super(code); }
}
export const MAX_ACCOUNTS = [3, 4] as const;
export class AccountManager {
  private readonly accounts: StoredAccount[] = [];
  private activeId: number | null = null;
  limit(): number {
    return MAX_ACCOUNTS[this.accounts.some((a) => a.premium) ? 1 : 0];
  }
  add(a: StoredAccount): void {
    if (this.accounts.some((x) => x.userId === a.userId)) throw new AccountError('ACCOUNT_ALREADY_ADDED');
    const limit = MAX_ACCOUNTS[this.accounts.some((x) => x.premium) || a.premium ? 1 : 0];
    if (this.accounts.length >= limit) throw new AccountError('ACCOUNTS_TOO_MUCH');
    this.accounts.push(a);
    this.activeId ??= a.userId;
  }
  switchTo(userId: number): StoredAccount {
    const a = this.accounts.find((x) => x.userId === userId);
    if (!a) throw new AccountError('ACCOUNT_NOT_FOUND');
    this.activeId = userId;
    return a;
  }
  active(): StoredAccount | undefined {
    return this.accounts.find((x) => x.userId === this.activeId);
  }
  remove(userId: number): void {
    const i = this.accounts.findIndex((x) => x.userId === userId);
    if (i < 0) throw new AccountError('ACCOUNT_NOT_FOUND');
    this.accounts.splice(i, 1);
    if (this.activeId === userId) this.activeId = this.accounts[0]?.userId ?? null;
  }
  list(): readonly StoredAccount[] {
    return this.accounts;
  }
}
