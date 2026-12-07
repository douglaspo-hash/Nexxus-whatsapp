import type { AppCtx, SessionInfo } from "./ctx.js";
import { CENTRAL } from "./ctx.js";

export interface Health {
  db: { ok: boolean; latencyMs: number | null; error: string | null };
  sessions: SessionInfo[];
  outbox: { pendente: number; enviando: number; erro: number; bloqueado: number; atrasadas: number; maisAntigaMin: number | null };
  errors24h: number;
}

/** Saúde: banco (SELECT 1 com timeout), sessões do WhatsApp e fila de envio. Nunca lança. */
export async function healthSnapshot(ctx: AppCtx): Promise<Health> {
  const db: Health["db"] = { ok: false, latencyMs: null, error: null };
  try {
    if (ctx.db.ping) db.latencyMs = await ctx.db.ping(3_000);
    else { const t0 = Date.now(); await ctx.db.query("SELECT 1"); db.latencyMs = Date.now() - t0; }
    db.ok = true;
  } catch (e) { db.error = String(e instanceof Error ? e.message : e).slice(0, 200); }
  const sessions = ctx.wa.status?.() ?? [];
  const outbox = { pendente: 0, enviando: 0, erro: 0, bloqueado: 0, atrasadas: 0, maisAntigaMin: null as number | null };
  let errors24h = 0;
  if (db.ok) {
    try {
      const now = ctx.clock.now();
      for (const r of await ctx.db.query<{ status: string; n: number }>("SELECT status, COUNT(*)::int n FROM outbox WHERE status <> 'enviado' GROUP BY status")) {
        if (r.status in outbox) (outbox as any)[r.status] = r.n;
      }
      const late = await ctx.db.one<{ n: number; oldest: Date | null }>(
        "SELECT COUNT(*)::int n, MIN(not_before) oldest FROM outbox WHERE status = 'pendente' AND not_before < $1", [new Date(now.getTime() - 5 * 60_000)]);
      outbox.atrasadas = late?.n ?? 0;
      outbox.maisAntigaMin = late?.oldest ? Math.round((now.getTime() - new Date(late.oldest).getTime()) / 60_000) : null;
      errors24h = (await ctx.db.one<{ n: number }>("SELECT COUNT(*)::int n FROM error_log WHERE created_at > $1", [new Date(now.getTime() - 86_400_000)]))?.n ?? 0;
    } catch { /* tabela nova ainda não migrada: mostra zeros */ }
  }
  return { db, sessions, outbox, errors24h };
}

export const centralInfo = (h: Health) => h.sessions.find((s) => s.session === CENTRAL) ?? null;
