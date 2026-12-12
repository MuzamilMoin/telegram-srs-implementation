import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
/**
 * Client-side passcode lock (BR-60): only a salted scrypt hash is kept on the device, never sent to the server.
 * The app locks after the chosen auto-lock interval of inactivity (1 min, 5 min, 1 h or 5 h).
 */
export const AUTO_LOCK_SEC = [60, 300, 3600, 18000] as const;
export class PasscodeError extends Error {
  constructor(readonly code: 'PASSCODE_INVALID' | 'AUTO_LOCK_INVALID' | 'PASSCODE_NOT_SET') { super(code); }
}
export class PasscodeLock {
  private salt: Buffer | null = null;
  private hash: Buffer | null = null;
  private autoLockSec = 3600;
  private lastActive = 0;
  private locked = false;
  constructor(private readonly now: () => number = Date.now) {}
  /** 4-digit PIN or an alphanumeric password of 4 to 64 characters. */
  set(passcode: string, autoLockSec: number = 3600): void {
    if (!/^[\x20-\x7e]{4,64}$/.test(passcode)) throw new PasscodeError('PASSCODE_INVALID');
    if (!(AUTO_LOCK_SEC as readonly number[]).includes(autoLockSec)) throw new PasscodeError('AUTO_LOCK_INVALID');
    this.salt = randomBytes(16);
    this.hash = scryptSync(passcode, this.salt, 32);
    this.autoLockSec = autoLockSec;
    this.lastActive = this.now();
    this.locked = false;
  }
  /** What is stored on the device: salt and hash only. */
  stored(): { salt: string; hash: string } | null {
    return this.salt && this.hash ? { salt: this.salt.toString('hex'), hash: this.hash.toString('hex') } : null;
  }
  touch(): void {
    if (!this.isLocked()) this.lastActive = this.now();
  }
  lock(): void {
    if (!this.hash) throw new PasscodeError('PASSCODE_NOT_SET');
    this.locked = true;
  }
  isLocked(): boolean {
    if (!this.hash) return false;
    if (!this.locked && this.now() - this.lastActive >= this.autoLockSec * 1000) this.locked = true;
    return this.locked;
  }
  unlock(passcode: string): boolean {
    if (!this.salt || !this.hash) throw new PasscodeError('PASSCODE_NOT_SET');
    const ok = timingSafeEqual(scryptSync(passcode, this.salt, 32), this.hash);
    if (ok) { this.locked = false; this.lastActive = this.now(); }
    return ok;
  }
}
