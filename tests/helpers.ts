import { openDb } from '../src/infra/db.js';
import { TestClock } from '../src/infra/clock.js';
import { type DevHttp, type DevSms, devGateways } from '../src/infra/gateways.js';
import { buildApp } from '../src/app.js';

/** Returns 'OK' or the DomainError code a promise rejects with. */
export const code = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return 'OK';
  } catch (e: any) {
    if (!e?.code) throw e;
    return e.code;
  }
};

/** Fresh app over an in-memory PGlite database, a test clock and dev gateways. */
export async function setup() {
  const db = await openDb('', undefined);
  const clock = new TestClock();
  const gw = devGateways();
  const app = buildApp({ db, clock, gw });
  const sms = gw.sms as DevSms;
  let n = 0;
  /** Registers a user through the real login flow; optionally Premium. */
  const user = async (name = `User${++n}`, premium = false): Promise<{ id: number; token: string; phone: string }> => {
    const phone = `+1555${String(1000000 + Math.floor(Math.random() * 8999999))}`;
    const { codeHash } = await app.auth.sendCode(phone);
    await app.auth.signIn(phone, codeHash, sms.sent.get(phone)!);
    const s = await app.auth.signUp(phone, codeHash, name);
    if (premium) await db.all(`UPDATE users SET premium_until = $2 WHERE id=$1`, [s.userId, new Date(+clock.now() + 365 * 86400e3)]);
    return { id: s.userId, token: s.token, phone };
  };
  return { app, db, clock, gw, sms, http: gw.http as DevHttp, user, close: () => db.close() };
}
