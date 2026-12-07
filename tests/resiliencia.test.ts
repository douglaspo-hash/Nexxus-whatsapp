import { afterEach, describe, expect, it, vi } from "vitest";
import { PgDb, type PoolLike } from "../src/db/db.js";
import { backoffDelay, classifyPgError, isReadOnlySql, withRetry } from "../src/db/retry.js";
import { installProcessGuards, redact } from "../src/errors.js";
import { routeInbound } from "../src/bot/router.js";
import { reconnectDelayMs } from "../src/wa/manager.js";
import { processOne, recoverStuck, retryDelayMs, MAX_SEND_ATTEMPTS } from "../src/wa/sender.js";
import { makeCtx, msg, seedStore, jidOf, FakeTransport } from "./helpers.js";
import { buildServer } from "../src/web/server.js";
import { enqueue } from "../src/outbox.js";

let close: (() => Promise<void>) | null = null;
afterEach(async () => { await close?.(); close = null; vi.restoreAllMocks(); });

const err = (code: string, message = code) => Object.assign(new Error(message), { code });
const noSleep = { sleep: async () => {}, random: () => 0.5 };

/** Pool falso: falha com os erros da lista, depois responde. */
function fakePool(failures: Error[]) {
  const calls: string[] = [];
  const pool: PoolLike = {
    async query(sql: string) { calls.push(sql); const e = failures.shift(); if (e) throw e; return { rows: [{ ok: 1 }] }; },
    async connect() { const e = failures.shift(); if (e) throw e; return { query: async () => ({ rows: [] }), release: () => {} } as any; },
    async end() {},
  };
  return { pool, calls };
}

describe("retry do banco (Neon)", () => {
  it("cold start / conexão recusada: repete e responde", async () => {
    const { pool, calls } = fakePool([err("57P03", "the database system is starting up"), err("ECONNREFUSED"), new Error("timeout exceeded when trying to connect")]);
    const db = new PgDb("postgres://x", { pool, retry: noSleep });
    expect(await db.one("INSERT INTO t VALUES (1) RETURNING 1")).toEqual({ ok: 1 }); // erro de CONEXÃO: nada executou, pode repetir até escrita
    expect(calls).toHaveLength(4);
  });

  it("conexão caiu no meio: repete leitura, mas NÃO repete escrita (poderia aplicar duas vezes)", async () => {
    const a = fakePool([new Error("Connection terminated unexpectedly")]);
    const dbA = new PgDb("postgres://x", { pool: a.pool, retry: noSleep });
    expect(await dbA.query("SELECT 1")).toHaveLength(1);
    expect(a.calls).toHaveLength(2);

    const b = fakePool([new Error("Connection terminated unexpectedly")]);
    const dbB = new PgDb("postgres://x", { pool: b.pool, retry: noSleep });
    await expect(dbB.query("UPDATE x SET y = 1")).rejects.toThrow(/terminated/);
    expect(b.calls).toHaveLength(1);
  });

  it("erro de SQL (não transitório) não é repetido; desiste após o limite", async () => {
    const a = fakePool([err("42P01", 'relation "nada" does not exist')]);
    await expect(new PgDb("postgres://x", { pool: a.pool, retry: noSleep }).query("SELECT * FROM nada")).rejects.toThrow(/does not exist/);
    expect(a.calls).toHaveLength(1);
    const b = fakePool(Array.from({ length: 10 }, () => err("ECONNREFUSED")));
    await expect(new PgDb("postgres://x", { pool: b.pool, retry: { ...noSleep, retries: 3 } }).query("SELECT 1")).rejects.toThrow();
    expect(b.calls).toHaveLength(4);
  });

  it("transação: repete só a abertura da conexão", async () => {
    const a = fakePool([err("ECONNRESET")]);
    // ECONNRESET ao conectar não é "connect" → não repete
    await expect(new PgDb("postgres://x", { pool: a.pool, retry: noSleep }).tx(async () => 1)).rejects.toThrow();
    const b = fakePool([err("ECONNREFUSED")]);
    expect(await new PgDb("postgres://x", { pool: b.pool, retry: noSleep }).tx(async () => 42)).toBe(42);
  });

  it("classificação, leitura e espera exponencial com jitter", async () => {
    expect(classifyPgError(err("57P03"))).toBe("connect");
    expect(classifyPgError(err("ECONNRESET"))).toBe("midquery");
    expect(classifyPgError(err("23505"))).toBe(null);
    expect(isReadOnlySql("  select * from x")).toBe(true);
    expect(isReadOnlySql("SELECT id FROM x FOR UPDATE")).toBe(false);
    expect(isReadOnlySql("WITH a AS (DELETE FROM x RETURNING 1) SELECT 1")).toBe(false);
    expect(backoffDelay(0, 300, 8000, 0)).toBe(150);
    expect(backoffDelay(0, 300, 8000, 1)).toBe(300);
    expect(backoffDelay(10, 300, 8000, 1)).toBe(8000);
    const waits: number[] = [];
    await expect(withRetry(async () => { throw err("ECONNREFUSED"); }, { retries: 3, sleep: async (ms) => { waits.push(ms); }, random: () => 1 })).rejects.toThrow();
    expect(waits).toEqual([300, 600, 1200]);
    // reconexão do WhatsApp: 2 s… até 2 min, sempre entre 50% e 100% do teto
    for (const r of [1, 3, 8, 20]) {
      const cap = Math.min(120_000, 2_000 * 2 ** (r - 1));
      expect(reconnectDelayMs(r, 0)).toBe(cap / 2);
      expect(reconnectDelayMs(r, 1)).toBe(cap);
    }
  });
});

describe("erros não derrubam o processo", () => {
  it("unhandledRejection/uncaughtException: registra no log de erros e NÃO chama process.exit", async () => {
    const t = await makeCtx(); close = t.close;
    const exit = vi.spyOn(process, "exit").mockImplementation((() => { throw new Error("process.exit chamado!"); }) as any);
    const g = installProcessGuards(t.ctx);
    try {
      expect(process.listeners("uncaughtException")).toContain(g.onUncaught);
      expect(process.listeners("unhandledRejection")).toContain(g.onUnhandled);
      g.onUncaught(new Error("explodiu com Bearer APP_USR-123456-segredo"));
      g.onUnhandled(new Error("promessa esquecida"));
      await new Promise((r) => setTimeout(r, 50));
      const rows = await t.db.query<{ source: string; message: string }>("SELECT source, message FROM error_log ORDER BY id");
      expect(rows.map((r) => r.source)).toEqual(["uncaughtException", "unhandledRejection"]);
      expect(rows[0].message).not.toContain("segredo");   // segredos mascarados
      expect(exit).not.toHaveBeenCalled();
    } finally { g.remove(); }
    expect(redact("postgres://user:senha@host/db")).toBe("postgres://***@host/db");
  });

  it("erro dentro do handler de mensagem não sobe (a conexão continua) e fica registrado", async () => {
    const t = await makeCtx(); close = t.close;
    const { storeId } = await seedStore(t.ctx);
    const realQuery = t.db.query.bind(t.db);
    let boom = true;
    t.db.query = (async (sql: string, p?: unknown[]) => {
      if (boom && sql.includes("INSERT INTO customers")) { boom = false; throw new Error("falha simulada no handler"); }
      return realQuery(sql, p);
    }) as any;
    await expect(routeInbound(t.ctx, msg(storeId, "5511911112222", "oi"))).resolves.toBeUndefined();
    const e = await t.db.one<any>("SELECT source, session, message FROM error_log");
    expect(e).toMatchObject({ source: "mensagem", session: storeId, message: "falha simulada no handler" });
    // a próxima mensagem é atendida normalmente
    await routeInbound(t.ctx, msg(storeId, "5511911112222", "oi"));
    expect((await t.db.one<any>("SELECT COUNT(*)::int n FROM outbox WHERE session = $1", [storeId])).n).toBeGreaterThan(0);
  });

  it("rota HTTP com erro responde 500, registra e o servidor segue respondendo /health", async () => {
    const t = await makeCtx(); close = t.close;
    const app = await buildServer(t.ctx);
    app.get("/teste-erro", async () => { throw new Error("falha numa rota"); });
    expect((await app.inject({ method: "GET", url: "/teste-erro" })).statusCode).toBe(500);
    expect((await app.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
    const ready = await app.inject({ method: "GET", url: "/ready" });
    expect(ready.statusCode).toBe(200);
    expect(ready.json().db.ok).toBe(true);
    expect((await t.db.one<any>("SELECT message FROM error_log WHERE source LIKE 'http%'")).message).toBe("falha numa rota");
    await app.close();
  });
});

describe("fila de envio persistente", () => {
  it("falha de envio volta para a fila com espera crescente; após o limite vira 'erro' registrado; nada se perde", async () => {
    const t = await makeCtx(); close = t.close;
    const { ctx, db } = t;
    const { storeId } = await seedStore(ctx);
    const C = "5511922223333";
    await routeInbound(ctx, msg(storeId, C, "oi"));
    await db.query("DELETE FROM outbox");
    await enqueue(ctx, db, { session: storeId, jid: jidOf(C), kind: "text", payload: { text: "olá" } });
    const wa = new FakeTransport();
    wa.sendText = async () => { throw new Error("socket fechado"); };
    for (let i = 1; i <= MAX_SEND_ATTEMPTS; i++) {
      expect(await processOne(ctx, storeId, wa, async () => {})).toBe(true);
      t.clock.advance(retryDelayMs(i) + 1000);
    }
    const row = await db.one<any>("SELECT status, attempts FROM outbox");
    expect(row).toEqual({ status: "erro", attempts: MAX_SEND_ATTEMPTS });
    expect((await db.one<any>("SELECT COUNT(*)::int n FROM error_log WHERE source = 'envio'")).n).toBe(1);
    expect(retryDelayMs(1)).toBe(30_000);
    expect(retryDelayMs(20)).toBe(30 * 60_000);
  });

  it("mensagem presa em 'enviando' (processo caiu no meio) volta para a fila", async () => {
    const t = await makeCtx(); close = t.close;
    const { ctx, db } = t;
    const { storeId } = await seedStore(ctx);
    await routeInbound(ctx, msg(storeId, "5511944445555", "oi"));
    await db.query("UPDATE outbox SET status = 'enviando', locked_at = $1", [ctx.clock.now()]);
    await recoverStuck(ctx, ctx.clock.now());                     // recém-reservada: não mexe
    expect((await db.one<any>("SELECT COUNT(*)::int n FROM outbox WHERE status = 'enviando'")).n).toBeGreaterThan(0);
    t.clock.advance(6 * 60_000);
    await recoverStuck(ctx, ctx.clock.now());                     // travada há > 5 min: volta
    expect((await db.one<any>("SELECT COUNT(*)::int n FROM outbox WHERE status = 'enviando'")).n).toBe(0);
    await db.query("UPDATE outbox SET status = 'enviando'");
    await recoverStuck(ctx);                                      // na subida: devolve todas
    expect((await db.one<any>("SELECT COUNT(*)::int n FROM outbox WHERE status = 'pendente'")).n).toBeGreaterThan(0);
  });
});
