import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { openDb } from './infra/db.js';
import { gatewaysFromEnv } from './infra/gateways.js';
import { buildApp } from './app.js';
import { createHttpApp } from './api/http.js';

const db = await openDb(process.env.DATABASE_URL, process.env.PGLITE_DIR ?? '.data/pglite');
const app = buildApp({ db, gw: gatewaysFromEnv() });
const server = createServer(createHttpApp(app));

/** Live updates: ws://host/ws?token=<session token>. */
const wss = new WebSocketServer({ server, path: '/ws' });
wss.on('connection', async (ws, req) => {
  try {
    const token = new URL(req.url ?? '', 'http://x').searchParams.get('token') ?? '';
    const uid = await app.auth.authenticate(token);
    const off = app.ctx.bus.subscribe(uid, (u) => ws.send(JSON.stringify(u)));
    ws.on('close', off);
    ws.send(JSON.stringify({ type: 'connected', userId: uid }));
  } catch {
    ws.close(4001, 'AUTH_KEY_UNREGISTERED');
  }
});

const jobs = setInterval(() => app.runJobs().catch((e) => console.error('jobs', e)), Number(process.env.JOB_INTERVAL_MS ?? 15000));
const port = Number(process.env.PORT ?? 3000);
server.listen(port, () => console.log(`Telegram SRS implementation on http://localhost:${port} (db: ${process.env.DATABASE_URL ? 'postgres' : 'embedded PGlite'})`));

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    clearInterval(jobs);
    wss.close();
    server.close(() => db.close().then(() => process.exit(0)));
  });
}
