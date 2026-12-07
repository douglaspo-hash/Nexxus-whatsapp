import pg from "pg";
import { classifyPgError, isReadOnlySql, withRetry, type RetryOpts } from "./retry.js";

/** Interface mínima de banco usada pelo app (Postgres real em produção, PGlite nos testes). */
export interface Db {
  query<T = any>(sql: string, params?: unknown[]): Promise<T[]>;
  one<T = any>(sql: string, params?: unknown[]): Promise<T | undefined>;
  /** Executa vários comandos SQL de uma vez (migrações). */
  exec(sql: string): Promise<void>;
  /** Transação: tudo ou nada. */
  tx<T>(fn: (db: Db) => Promise<T>): Promise<T>;
  close(): Promise<void>;
  /** Latência de um SELECT 1 (ms), com timeout. Opcional. */
  ping?(timeoutMs?: number): Promise<number>;
}

// int8 (COUNT, SUM) como número
pg.types.setTypeParser(20, (v) => Number(v));
pg.types.setTypeParser(1700, (v) => Number(v));

class PgClientDb implements Db {
  constructor(private c: pg.PoolClient) {}
  async query<T>(sql: string, params: unknown[] = []) { return (await this.c.query(sql, params as any[])).rows as T[]; }
  async one<T>(sql: string, params: unknown[] = []) { return (await this.query<T>(sql, params))[0]; }
  async exec(sql: string) { await this.c.query(sql); }
  async tx<T>(fn: (db: Db) => Promise<T>) {
    // transação aninhada vira savepoint
    await this.c.query("SAVEPOINT sp");
    try { const r = await fn(this); await this.c.query("RELEASE SAVEPOINT sp"); return r; }
    catch (e) { await this.c.query("ROLLBACK TO SAVEPOINT sp"); throw e; }
  }
  async close() {}
}

/** Pool mínimo usado pelo PgDb (permite testar o retry com um pool falso). */
export interface PoolLike {
  query(sql: string, params?: any[]): Promise<{ rows: any[] }>;
  connect(): Promise<pg.PoolClient>;
  end(): Promise<void>;
  on?(ev: "error", fn: (e: Error) => void): unknown;
}

export class PgDb implements Db {
  readonly pool: PoolLike;
  private retry: RetryOpts;
  constructor(url: string, opts: { pool?: PoolLike; retry?: RetryOpts; onError?: (e: unknown) => void } = {}) {
    const ssl = /sslmode=require|neon\.tech/.test(url) ? { rejectUnauthorized: false } : undefined;
    // poucas conexões: Neon free e Render free (512 MB). Timeouts: conexão 15 s (cold start do Neon), comando 30 s.
    this.pool = opts.pool ?? new pg.Pool({
      connectionString: url, max: Number(process.env.DB_POOL_MAX || 5), ssl, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 15_000,
      statement_timeout: 30_000, query_timeout: 35_000, keepAlive: true,
    } as pg.PoolConfig);
    // conexão ociosa derrubada pelo Neon ao suspender: o pool descarta e reabre sozinho (nunca derruba o processo)
    this.pool.on?.("error", (e) => opts.onError?.(e));
    this.retry = opts.retry ?? {};
  }
  /** Comando avulso: repete erro de conexão sempre; queda no meio só para leitura. */
  async query<T>(sql: string, params: unknown[] = []) {
    const ro = isReadOnlySql(sql);
    return withRetry(async () => (await this.pool.query(sql, params as any[])).rows as T[], {
      ...this.retry, canRetry: (e) => { const k = classifyPgError(e); return k === "connect" || (k === "midquery" && ro); },
    });
  }
  async one<T>(sql: string, params: unknown[] = []) { return (await this.query<T>(sql, params))[0]; }
  async exec(sql: string) {
    await withRetry(async () => { await this.pool.query(sql); }, { ...this.retry, canRetry: (e) => classifyPgError(e) === "connect" });
  }
  async tx<T>(fn: (db: Db) => Promise<T>) {
    // só a abertura da conexão é repetida: dentro da transação, um erro desfaz tudo e sobe para quem chamou
    const c = await withRetry(() => this.pool.connect(), { ...this.retry, canRetry: (e) => classifyPgError(e) === "connect" });
    let broken = false;
    try {
      await c.query("BEGIN");
      const r = await fn(new PgClientDb(c));
      await c.query("COMMIT");
      return r;
    } catch (e) {
      if (classifyPgError(e)) broken = true;
      await c.query("ROLLBACK").catch(() => {});
      throw e;
    } finally { c.release(broken ? true : undefined); }
  }
  async ping(timeoutMs = 3_000): Promise<number> {
    const t0 = Date.now();
    await Promise.race([
      this.pool.query("SELECT 1"),
      new Promise((_, rej) => setTimeout(() => rej(new Error("timeout no ping do banco")), timeoutMs).unref?.()),
    ]);
    return Date.now() - t0;
  }
  async close() { await this.pool.end(); }
}
