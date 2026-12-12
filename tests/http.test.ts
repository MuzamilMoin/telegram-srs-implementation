import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createHttpApp } from '../src/api/http.js';
import { setup } from './helpers.js';

test('HTTP API: login flow, Bearer auth, send message, Bot API envelope', async () => {
  const t = await setup();
  const server = createHttpApp(t.app).listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (path: string, body: unknown, token?: string) =>
    fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  try {
    const phone = '+15557770000';
    const { codeHash } = await (await post('/v1/auth/sendCode', { phone })).json();
    const r1 = await (await post('/v1/auth/signIn', { phone, codeHash, code: t.sms.sent.get(phone) })).json();
    assert.equal(r1.signUpRequired, true);
    const { token, userId } = await (await post('/v1/auth/signUp', { phone, codeHash, firstName: 'Ann' })).json();

    assert.equal((await post('/v1/channels', { title: 'x' })).status, 401);
    const other = await t.user();
    const sent = await post(`/v1/peers/${other.id}/messages`, { text: 'hello' }, token);
    assert.equal(sent.status, 200);
    const tooLong = await post(`/v1/peers/${other.id}/messages`, { text: 'x'.repeat(5000) }, token);
    assert.equal(tooLong.status, 400);
    assert.equal((await tooLong.json()).error, 'MESSAGE_TOO_LONG');

    const bot = await (await post('/v1/bots', { name: 'Echo', username: 'echo_test_bot' }, token)).json();
    const me = await (await fetch(`${base}/bot${bot.token}/getMe`)).json();
    assert.deepEqual([me.ok, me.result.username], [true, 'echo_test_bot']);
    const bad = await fetch(`${base}/botnope/getMe`);
    assert.equal(bad.status, 401);
    assert.equal((await bad.json()).ok, false);
    assert.ok(userId > 0);
  } finally {
    server.close();
    await t.close();
  }
});
