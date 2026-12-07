import pino from "pino";
import { applySettingsOverrides, loadConfig } from "./config.js";
import { PgDb } from "./db/db.js";
import { migrate } from "./db/migrate.js";
import { withRetry } from "./db/retry.js";
import { Crypto } from "./lib/crypto.js";
import { systemClock } from "./lib/clock.js";
import { HttpMpClient } from "./payments/mercadopago.js";
import { makeAi } from "./ai.js";
import type { AppCtx } from "./ctx.js";
import { SessionManager, StaticRegistry } from "./wa/manager.js";
import { recoverStuck } from "./wa/sender.js";
import { buildServer } from "./web/server.js";
import { startJobs } from "./jobs.js";
import { BRAND } from "./brand.js";
import { installProcessGuards, recordError } from "./errors.js";
import { createOwnerSetupLink, ownerPasswordHash } from "./web/owner-auth.js";

/**
 * Um único processo: painel web + webhooks (Fastify na porta $PORT) + conexões do WhatsApp + rotinas.
 * Pensado para Render free (sistema de arquivos efêmero): nada é gravado em disco, tudo fica no Postgres.
 */
async function main() {
  const config = loadConfig();
  const logger = pino({ level: process.env.LOG_LEVEL || "info" });
  const ctx = { config, log: logger, clock: systemClock, crypto: new Crypto(config.encryptionKey), mp: new HttpMpClient(),
    ai: makeAi(config.aiProvider), wa: undefined as never, random: Math.random } as unknown as AppCtx;

  // 0) guardas globais ANTES de qualquer coisa: erro solto é registrado e o processo continua
  const db = new PgDb(config.databaseUrl, {
    onError: (e) => logger.warn({ err: String(e) }, "conexão ociosa do banco caiu (o pool reabre sozinho)"),
    retry: { onRetry: (n, e, ms) => logger.warn({ tentativa: n, esperaMs: ms, err: String((e as Error)?.message ?? e) }, "banco indisponível, tentando de novo") },
  });
  ctx.db = db;
  installProcessGuards(ctx);

  // 1) banco: espera o Neon acordar (cold start) com várias tentativas e aplica as migrações
  const applied = await withRetry(() => migrate(db), {
    retries: 10, baseMs: 1_000, maxMs: 15_000,
    onRetry: (n, e, ms) => logger.warn({ tentativa: n, esperaMs: ms, err: String((e as Error)?.message ?? e) }, "aguardando o banco para migrar"),
  });
  if (applied.length) logger.info({ applied }, "migrações aplicadas");
  await applySettingsOverrides(ctx);

  // WA_DISABLED=1: sobe só painel/webhooks/rotinas, sem conectar WhatsApp (teste local / manutenção)
  const waOff = process.env.WA_DISABLED === "1";
  const manager = waOff ? null : new SessionManager(ctx, logger.child({ mod: "wa" }) as any);
  ctx.wa = manager ?? new StaticRegistry();
  if (waOff) logger.warn("WA_DISABLED=1: WhatsApp desligado neste processo");

  // 2) HTTP primeiro: o Render precisa ver a porta aberta rápido
  const app = await buildServer(ctx);
  await app.listen({ port: config.port, host: "0.0.0.0" });
  logger.info({ port: config.port }, `${BRAND.name} no ar`);

  // 3) primeira inicialização: link de uso único (30 min) para criar a senha do Painel do Dono
  if (!(await ownerPasswordHash(ctx))) {
    const link = await createOwnerSetupLink(ctx);
    logger.warn(`PAINEL DO DONO: defina a senha em até 30 min (link de uso único): ${link}`);
  }

  // 4) WhatsApp: restaura todas as sessões salvas no Postgres (sem QR novo) + watchdog de 1 em 1 minuto
  await recoverStuck(ctx);
  if (manager) {
    manager.startAll().catch((e) => recordError(ctx, "wa:startAll", e));
    manager.startWatchdog();
  }

  // 5) rotinas de 1 em 1 minuto
  const stopJobs = startJobs(ctx);

  // Desligamento suave (o Render manda SIGTERM em deploy/reinício): para rotinas, fecha sockets SEM deslogar e fecha o pool.
  let closing = false;
  const shutdown = async (sig: string) => {
    if (closing) return; closing = true;
    logger.info({ sig }, "desligando");
    const force = setTimeout(() => { logger.warn("desligamento demorou demais, saindo"); process.exit(0); }, 20_000);
    force.unref();
    await app.close().catch(() => {});        // para de aceitar requisições
    await stopJobs().catch(() => {});        // espera a rodada de rotinas em andamento
    await manager?.stopAll().catch(() => {}); // fecha sockets (sessão continua salva)
    await db.close().catch(() => {});
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((e) => { console.error("Falha ao iniciar:", e instanceof Error ? e.message : e); process.exit(1); });
