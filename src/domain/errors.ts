/** Domain error: `code` follows Telegram's RPC error names; `status` is the HTTP status the API returns. */
const STATUS: [RegExp, number][] = [
  [/^(AUTH_|SESSION_|BOT_TOKEN_INVALID)/, 401],
  [/(NOT_FOUND|NOT_OCCUPIED)$/, 404],
  [/(FLOOD|SLOWMODE)/, 420],
  [/(DUPLICATE|OCCUPIED|ALREADY|WEBHOOK_ACTIVE|BUSY)/, 409],
  [/(FORBIDDEN|REQUIRED|BLOCKED|PRIVACY|RESTRICTED|BANNED|CANT_INITIATE|PRIVATE|KICKED)/, 403],
];

export class DomainError extends Error {
  constructor(readonly code: string, readonly detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
  }
  get status(): number {
    return STATUS.find(([re]) => re.test(this.code))?.[1] ?? 400;
  }
}

export const fail = (code: string, detail?: string): never => {
  throw new DomainError(code, detail);
};
