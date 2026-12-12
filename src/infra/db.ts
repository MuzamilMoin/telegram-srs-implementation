import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync, readFileSync } from 'node:fs';
import { DomainError } from '../domain/errors.js';

/** Anything with query(sql, params): pg.Pool in production, PGlite (embedded Postgres) in dev and tests. */
export interface Queryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[] }>;
}
export type Row = Record<string, any>;
/** Runs fn on one connection inside BEGIN ... COMMIT, or ROLLBACK when fn throws. */
export type TxRunner = <T>(fn: (q: Queryable) => Promise<T>) => Promise<T>;
type TxState = { q: Queryable; afterCommit: (() => unknown)[] };

const norm = (v: any): any => (typeof v === 'bigint' ? Number(v) : Array.isArray(v) ? v.map(norm) : v);

/** Maps Postgres constraint errors to domain errors, so CHECK constraints surface as business-rule violations. */
function mapPgError(e: any): unknown {
  if (e instanceof DomainError) return e;
  const detail = e?.constraint ?? e?.message;
  switch (e?.code) {
    case '23514': case '23502': return new DomainError('CONSTRAINT_VIOLATION', detail);
    case '23505': return new DomainError('DUPLICATE', detail);
    case '23503': return new DomainError('NOT_FOUND', detail);
    case '22001': return new DomainError('TOO_LONG', detail);
    case '2201B': return new DomainError('CONSTRAINT_VIOLATION', detail);
    default: return e;
  }
}

export class Db {
  private readonly current = new AsyncLocalStorage<TxState>();

  constructor(private readonly q: Queryable, private readonly closer?: () => Promise<void>, private readonly runTx?: TxRunner) {}

  /**
   * Unit of work: every query made inside fn (also in nested service calls) runs in ONE database transaction.
   * A nested tx joins the outer one. If fn throws, all its writes are rolled back and the error is rethrown.
   * Callbacks registered with afterCommit (live updates, pushes) run only after a successful commit.
   */
  async tx<T>(fn: () => Promise<T>): Promise<T> {
    if (this.current.getStore()) return fn();
    if (!this.runTx) throw new Error('this database connection does not support transactions');
    const afterCommit: (() => unknown)[] = [];
    const result = await this.runTx((q) => this.current.run({ q, afterCommit }, fn));
    for (const cb of afterCommit) this.runAfter(cb);
    return result;
  }

  /**
   * Runs cb after the current transaction commits (immediately when there is no transaction); dropped on rollback.
   * An async cb (a webhook call, a push) runs in the background: the transaction and its row locks are already released.
   */
  afterCommit(cb: () => unknown): void {
    const t = this.current.getStore();
    if (t) t.afterCommit.push(cb);
    else this.runAfter(cb);
  }

  private readonly background = new Set<Promise<unknown>>();

  private runAfter(cb: () => unknown): void {
    try {
      const r = cb();
      if (r instanceof Promise) {
        const p: Promise<unknown> = r.catch((e) => console.error('after-commit task failed:', e)).finally(() => this.background.delete(p));
        this.background.add(p);
      }
    } catch (e) {
      console.error('after-commit task failed:', e);
    }
  }

  /** Waits until every background after-commit task has finished. */
  async idle(): Promise<void> {
    while (this.background.size) await Promise.all([...this.background]);
  }

  get inTransaction(): boolean {
    return !!this.current.getStore();
  }

  async all(sql: string, params: unknown[] = []): Promise<Row[]> {
    try {
      const r = await (this.current.getStore()?.q ?? this.q).query(sql, params);
      return r.rows.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, norm(v)])));
    } catch (e) {
      throw mapPgError(e);
    }
  }

  async one(sql: string, params: unknown[] = []): Promise<Row | undefined> {
    return (await this.all(sql, params))[0];
  }

  async close(): Promise<void> {
    await this.idle();
    await this.closer?.();
  }
}

export const schemaSql = (): string => readFileSync(new URL('../../db/schema.sql', import.meta.url), 'utf8');

/** DATABASE_URL set: PostgreSQL via pg. Otherwise embedded PGlite (in memory, or on disk when dataDir is given). */
export async function openDb(url = process.env.DATABASE_URL, dataDir = process.env.PGLITE_DIR): Promise<Db> {
  if (url) {
    const pg = (await import('pg')).default;
    pg.types.setTypeParser(20, (v: string) => Number(v));
    pg.types.setTypeParser(1016 as never, (v: string) => (v === '{}' ? [] : v.slice(1, -1).split(',').map(Number)));
    const pool = new pg.Pool({ connectionString: url });
    await pool.query(schemaSql());
    const runTx: TxRunner = async (fn) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const r = await fn({ query: (s, p) => client.query(s, p as any[]) });
        await client.query('COMMIT');
        return r;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw e;
      } finally {
        client.release();
      }
    };
    return new Db({ query: (s, p) => pool.query(s, p as any[]) }, () => pool.end(), runTx);
  }
  const { PGlite } = await import('@electric-sql/pglite');
  if (dataDir) mkdirSync(dataDir, { recursive: true });
  const lite = new PGlite(dataDir);
  await lite.exec(schemaSql());
  // PGlite has one connection: its transaction() holds a lock, so other requests wait until COMMIT/ROLLBACK.
  const runTx: TxRunner = (fn) => lite.transaction((t) => fn({ query: (s, p) => t.query(s, p as any[]) }));
  return new Db({ query: (s, p) => lite.query(s, p as any[]) }, () => lite.close(), runTx);
}
