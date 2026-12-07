import type { AppCtx } from "./ctx.js";

/** Grava um erro estruturado (aparece no Painel do Dono → Saúde). Nunca lança: falha ao gravar só vai para o log. */
export async function recordError(ctx: Pick<AppCtx, "db" | "log" | "clock">, source: string, err: unknown, session?: string | null): Promise<void> {
  const e = err instanceof Error ? err : new Error(typeof err === "string" ? err : JSON.stringify(err));
  const message = redact(e.message).slice(0, 1000);
  const stack = e.stack ? redact(e.stack).slice(0, 4000) : null;
  ctx.log.error({ source, session: session ?? undefined, err: message }, "erro registrado");
  try {
    await ctx.db.query("INSERT INTO error_log (source, session, message, stack, created_at) VALUES ($1,$2,$3,$4,$5)",
      [source, session ?? null, message, stack, ctx.clock.now()]);
  } catch { /* banco fora: fica só no log do processo */ }
}

/** Remove tokens que possam aparecer em mensagens de erro (Bearer, APP_USR-, chaves longas). */
export function redact(s: string): string {
  return String(s)
    .replace(/Bearer\s+[\w.-]+/gi, "Bearer ***")
    .replace(/APP_USR-[\w-]+/g, "APP_USR-***")
    .replace(/TEST-[\w-]{20,}/g, "TEST-***")
    .replace(/postgres(ql)?:\/\/[^\s@]+@/gi, "postgres://***@");
}

/**
 * Guardas globais do processo: registram e NÃO derrubam.
 * Retorna os handlers (para teste) e uma função que os remove.
 */
export function installProcessGuards(ctx: Pick<AppCtx, "db" | "log" | "clock">, proc: NodeJS.Process = process) {
  const onUnhandled = (reason: unknown) => { void recordError(ctx, "unhandledRejection", reason); };
  const onUncaught = (err: unknown) => { void recordError(ctx, "uncaughtException", err); };
  proc.on("unhandledRejection", onUnhandled);
  proc.on("uncaughtException", onUncaught);
  return { onUnhandled, onUncaught, remove: () => { proc.off("unhandledRejection", onUnhandled); proc.off("uncaughtException", onUncaught); } };
}
