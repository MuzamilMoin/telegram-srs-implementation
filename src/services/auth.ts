import { createPublicKey, randomBytes, randomInt, scryptSync, timingSafeEqual, verify } from 'node:crypto';
import { fail } from '../domain/errors.js';
import { LIMITS } from '../domain/rules.js';
import { type Ctx, secs } from './context.js';

const hashPassword = (password: string, salt: string): string => scryptSync(password, salt, 32).toString('hex');

/** Module 1: phone login, 2-step verification, sessions, account self-destruct. */
export class AuthService {
  constructor(private readonly ctx: Ctx) {}

  async sendCode(phone: string): Promise<{ codeHash: string; registered: boolean }> {
    const { db, clock, gw } = this.ctx;
    if (!/^\+[1-9]\d{6,14}$/.test(phone)) fail('PHONE_NUMBER_INVALID');
    const now = clock.now();
    const recent = await db.one('SELECT count(*)::int AS n FROM login_codes WHERE phone=$1 AND created_at > $2', [phone, new Date(+now - 3600e3)]);
    if (recent!.n >= LIMITS.codesPerHour) fail('FLOOD_WAIT');
    const code = randomInt(0, 100000).toString().padStart(5, '0');
    const codeHash = randomBytes(8).toString('hex');
    await db.all('INSERT INTO login_codes (code_hash, phone, code, created_at, expires_at) VALUES ($1,$2,$3,$4,$5)', [codeHash, phone, code, now, new Date(+now + LIMITS.codeTtlSec * 1000)]);
    await gw.sms.sendCode(phone, code);
    return { codeHash, registered: !!(await db.one('SELECT 1 FROM users WHERE phone=$1', [phone])) };
  }

  private async checkCode(phone: string, codeHash: string, code: string): Promise<void> {
    const { db, clock } = this.ctx;
    const row = await db.one('SELECT * FROM login_codes WHERE code_hash=$1', [codeHash]);
    if (!row || row.phone !== phone) fail('PHONE_CODE_INVALID');
    if (row!.used || new Date(row!.expires_at) <= clock.now()) fail('PHONE_CODE_EXPIRED');
    if (row!.attempts >= LIMITS.codeAttempts) fail('FLOOD_WAIT');
    if (row!.code !== code) {
      await db.all('UPDATE login_codes SET attempts = attempts + 1 WHERE code_hash=$1', [codeHash]);
      fail('PHONE_CODE_INVALID');
    }
    await db.all('UPDATE login_codes SET verified=true WHERE code_hash=$1', [codeHash]);
  }

  private async newSession(userId: number, device: string): Promise<{ token: string; userId: number }> {
    const token = randomBytes(24).toString('base64url');
    const now = this.ctx.clock.now();
    await this.ctx.db.all('INSERT INTO sessions (token, user_id, device, created_at, last_active) VALUES ($1,$2,$3,$4,$4)', [token, userId, device, now]);
    await this.ctx.db.all('UPDATE users SET last_seen=$2 WHERE id=$1', [userId, now]);
    return { token, userId };
  }

  async signIn(phone: string, codeHash: string, code: string, device = 'web') {
    const { db, clock } = this.ctx;
    await this.checkCode(phone, codeHash, code);
    const user = await db.one('SELECT id FROM users WHERE phone=$1', [phone]);
    if (!user) return { signUpRequired: true as const };
    await db.all('UPDATE login_codes SET used=true WHERE code_hash=$1', [codeHash]);
    const pwd = await db.one('SELECT hint FROM password_settings WHERE user_id=$1', [user.id]);
    if (pwd) {
      const loginToken = randomBytes(24).toString('base64url');
      await db.all('INSERT INTO pending_logins (token, user_id, expires_at) VALUES ($1,$2,$3)', [loginToken, user.id, new Date(+clock.now() + 600e3)]);
      return { passwordNeeded: true as const, loginToken, hint: pwd.hint as string | null };
    }
    return this.newSession(user.id, device);
  }

  async signUp(phone: string, codeHash: string, firstName: string, lastName?: string, device = 'web') {
    return this.ctx.db.tx(async () => {
      const { db, clock } = this.ctx;
      const row = await db.one('SELECT * FROM login_codes WHERE code_hash=$1', [codeHash]);
      if (!row || row.phone !== phone || !row.verified) fail('PHONE_CODE_INVALID');
      if (row!.used || new Date(row!.expires_at) <= clock.now()) fail('PHONE_CODE_EXPIRED');
      if (await db.one('SELECT 1 FROM users WHERE phone=$1', [phone])) fail('PHONE_NUMBER_OCCUPIED');
      const u = await db.one('INSERT INTO users (phone, first_name, last_name, created_at) VALUES ($1,$2,$3,$4) RETURNING id', [phone, firstName, lastName ?? null, clock.now()]);
      await db.all('UPDATE login_codes SET used=true WHERE code_hash=$1', [codeHash]);
      return this.newSession(u!.id, device);
    });
  }

  async checkPassword(loginToken: string, password: string, device = 'web') {
    const { db, clock } = this.ctx;
    const p = await db.one('SELECT * FROM pending_logins WHERE token=$1', [loginToken]);
    if (!p || new Date(p.expires_at) <= clock.now()) fail('AUTH_LOGIN_EXPIRED');
    const s = (await db.one('SELECT * FROM password_settings WHERE user_id=$1', [p!.user_id]))!;
    if (!timingSafeEqual(Buffer.from(hashPassword(password, s.srp_salt)), Buffer.from(s.srp_verifier))) fail('PASSWORD_HASH_INVALID');
    await db.all('DELETE FROM pending_logins WHERE token=$1', [loginToken]);
    return this.newSession(p!.user_id, device);
  }

  /** SST Login: PasswordNeeded --forgot, email set--> Recovery. Sends a 6-digit code to the recovery email. */
  async requestPasswordRecovery(loginToken: string): Promise<{ emailPattern: string }> {
    const { db, clock, gw } = this.ctx;
    const p = await db.one('SELECT * FROM pending_logins WHERE token=$1', [loginToken]);
    if (!p || new Date(p.expires_at) <= clock.now()) fail('AUTH_LOGIN_EXPIRED');
    const s = await db.one('SELECT recovery_email FROM password_settings WHERE user_id=$1', [p!.user_id]);
    if (!s?.recovery_email) fail('PASSWORD_RECOVERY_NA');
    const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
    await db.all('UPDATE pending_logins SET recovery_code=$2 WHERE token=$1', [loginToken, code]);
    await gw.sms.sendCode(s!.recovery_email, code);
    const [name, domain] = String(s!.recovery_email).split('@');
    return { emailPattern: `${name[0]}***@${domain}` };
  }

  /** Recovery --correct email code--> Authorized. The forgotten password is removed. */
  async recoverPassword(loginToken: string, code: string, device = 'web') {
    return this.ctx.db.tx(async () => {
      const { db, clock } = this.ctx;
      const p = await db.one('SELECT * FROM pending_logins WHERE token=$1', [loginToken]);
      if (!p || new Date(p.expires_at) <= clock.now()) fail('AUTH_LOGIN_EXPIRED');
      if (!p!.recovery_code || p!.recovery_code !== code) fail('CODE_INVALID');
      await db.all('DELETE FROM password_settings WHERE user_id=$1', [p!.user_id]);
      await db.all('DELETE FROM pending_logins WHERE token=$1', [loginToken]);
      return this.newSession(p!.user_id, device);
    });
  }

  /** WebAuthn-style challenge, single use, valid 5 minutes. */
  async passkeyChallenge(): Promise<{ challenge: string }> {
    const challenge = randomBytes(32).toString('base64url');
    await this.ctx.db.all('INSERT INTO passkey_challenges (challenge, created_at) VALUES ($1,$2)', [challenge, this.ctx.clock.now()]);
    return { challenge };
  }

  /** Register a passkey: the public key (SPKI PEM) is stored, the private key never leaves the device. */
  async registerPasskey(userId: number, id: string, publicKeyPem: string, name?: string): Promise<void> {
    try { createPublicKey(publicKeyPem); } catch { fail('PASSKEY_INVALID'); }
    await this.ctx.db.all('INSERT INTO passkeys (id, user_id, public_key, name) VALUES ($1,$2,$3,$4)', [id, userId, publicKeyPem, name ?? null]);
  }

  /** LST loginWithPasskey: signature over "challenge.signCount"; signCount must grow (cloned authenticator check). */
  async loginWithPasskey(a: { id: string; challenge: string; signCount: number; signature: string }, device = 'web') {
    const { db, clock } = this.ctx;
    const pk = await db.one('SELECT * FROM passkeys WHERE id=$1', [a.id]);
    if (!pk) fail('PASSKEY_INVALID');
    const ch = await db.one('UPDATE passkey_challenges SET used=true WHERE challenge=$1 AND NOT used AND created_at > $2 RETURNING 1', [a.challenge, new Date(+clock.now() - 300e3)]);
    let ok = false;
    try { ok = !!ch && verify('sha256', Buffer.from(`${a.challenge}.${a.signCount}`), pk!.public_key, Buffer.from(a.signature, 'base64url')); } catch { ok = false; }
    if (!ok || a.signCount <= Number(pk!.sign_count)) fail('PASSKEY_INVALID');
    await db.all('UPDATE passkeys SET sign_count=$2 WHERE id=$1', [a.id, a.signCount]);
    return this.newSession(pk!.user_id, device);
  }

  /** Server keeps only a salted scrypt verifier, never the password. */
  async setPassword(userId: number, password: string, hint?: string, currentPassword?: string, recoveryEmail?: string): Promise<void> {
    const { db } = this.ctx;
    const s = await db.one('SELECT * FROM password_settings WHERE user_id=$1', [userId]);
    if (s && (!currentPassword || hashPassword(currentPassword, s.srp_salt) !== s.srp_verifier)) fail('PASSWORD_HASH_INVALID');
    if (password.length < 1) fail('PASSWORD_EMPTY');
    if (hint && hint.includes(password)) fail('PASSWORD_HINT_INVALID');
    const salt = randomBytes(16).toString('hex');
    if (recoveryEmail && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(recoveryEmail)) fail('EMAIL_INVALID');
    await db.all(`INSERT INTO password_settings (user_id, srp_salt, srp_verifier, hint, recovery_email) VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT (user_id) DO UPDATE SET srp_salt=$2, srp_verifier=$3, hint=$4, recovery_email=coalesce($5, password_settings.recovery_email)`, [userId, salt, hashPassword(password, salt), hint ?? null, recoveryEmail ?? null]);
  }

  async authenticate(token: string): Promise<number> {
    const { db, clock } = this.ctx;
    const s = await db.one('SELECT user_id FROM sessions WHERE token=$1', [token]);
    if (!s) fail('AUTH_KEY_UNREGISTERED');
    const now = clock.now();
    await db.all('UPDATE sessions SET last_active=$2 WHERE token=$1', [token, now]);
    await db.all('UPDATE users SET last_seen=$2 WHERE id=$1', [s!.user_id, now]);
    return s!.user_id;
  }

  async logout(token: string): Promise<void> {
    await this.ctx.db.all('DELETE FROM sessions WHERE token=$1', [token]);
  }

  async sessions(userId: number) {
    return this.ctx.db.all('SELECT device, created_at, last_active, left(token, 6) AS id FROM sessions WHERE user_id=$1 ORDER BY created_at', [userId]);
  }

  /** A session younger than 24 h cannot terminate other sessions (stolen-device protection). */
  async terminateOthers(token: string): Promise<number> {
    const { db, clock } = this.ctx;
    const s = (await db.one('SELECT * FROM sessions WHERE token=$1', [token])) ?? fail('AUTH_KEY_UNREGISTERED');
    if (secs(clock.now(), new Date(s.created_at)) < LIMITS.freshSessionSec) fail('FRESH_RESET_AUTHORISATION_FORBIDDEN');
    const rows = await db.all('DELETE FROM sessions WHERE user_id=$1 AND token<>$2 RETURNING token', [s.user_id, token]);
    return rows.length;
  }

  /** LST terminate(caller, hash): same 24 h rule; the id is the 6-char prefix shown by sessions(). */
  async terminate(token: string, id: string): Promise<void> {
    const { db, clock, bus } = this.ctx;
    const s = (await db.one('SELECT * FROM sessions WHERE token=$1', [token])) ?? fail('AUTH_KEY_UNREGISTERED');
    if (secs(clock.now(), new Date(s.created_at)) < LIMITS.freshSessionSec) fail('FRESH_RESET_AUTHORISATION_FORBIDDEN');
    const rows = await db.all('DELETE FROM sessions WHERE user_id=$1 AND left(token, 6)=$2 AND token<>$3 RETURNING device', [s.user_id, id, token]);
    if (!rows.length) fail('HASH_INVALID');
    bus.publish(s.user_id, { type: 'sessionTerminated', id });
  }

  async setAccountTtl(userId: number, days: number): Promise<void> {
    if (![30, 90, 180, 365].includes(days)) fail('TTL_DAYS_INVALID');
    await this.ctx.db.all('UPDATE users SET account_ttl_days=$2 WHERE id=$1', [userId, days]);
  }

  /** Job: delete accounts inactive longer than their self-destruct period. */
  async deleteInactive(): Promise<number> {
    const rows = await this.ctx.db.all(
      `DELETE FROM users WHERE NOT is_bot AND coalesce(last_seen, created_at) + account_ttl_days * interval '1 day' < $1 RETURNING id`,
      [this.ctx.clock.now()],
    );
    return rows.length;
  }
}
