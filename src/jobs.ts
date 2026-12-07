import type { AppCtx } from "./ctx.js";
import { runPendingOrders } from "./store/orders.js";
import { runGroupExpiry } from "./store/groups.js";
import { runPartnerPosts, runPlatformPosts, runPromoSchedules } from "./store/promo.js";
import { runStoreExpiryNotices, confirmPlatformPayment } from "./platform/platform.js";
import { runWeeklyDraw } from "./bot/central.js";
import { spParts } from "./lib/format.js";
import { CENTRAL } from "./ctx.js";
import { sendText } from "./outbox.js";
import { recordError } from "./errors.js";
import { recoverStuck } from "./wa/sender.js";

/** Rotina de 1 em 1 minuto. Cada parte é independente: uma falha não trava as outras. */
export async function runJobsOnce(ctx: AppCtx) {
  const now = ctx.clock.now();
  const parts: [string, () => Promise<unknown>][] = [
    ["fila-travada", () => recoverStuck(ctx, now)],
    ["pedidos", () => runPendingOrders(ctx)],
    ["planos-pendentes", async () => {
      // confirma Pix de planos pela consulta GET /v1/payments/{id} (independe do webhook)
      const rows = await ctx.db.query<{ id: string; pay_id: string; created_at: Date }>(
        "SELECT id, pay_id, created_at FROM platform_orders WHERE status = 'pendente' AND pay_id IS NOT NULL AND created_at <= $1 AND created_at >= $2 ORDER BY created_at LIMIT 50",
        [new Date(now.getTime() - 60_000), new Date(now.getTime() - 86_400_000)]);
      for (const o of rows) {
        try { await confirmPlatformPayment(ctx, o.pay_id); } catch (e) { ctx.log.warn({ err: String(e), order: o.id }, "consulta de plano falhou"); }
      }
      await ctx.db.query("UPDATE platform_orders SET status = 'expirado' WHERE status = 'pendente' AND created_at < $1", [new Date(now.getTime() - 86_400_000)]);
    }],
    ["grupos", () => runGroupExpiry(ctx)],
    ["agendamentos", () => runPromoSchedules(ctx)],
    ["posts-plataforma", () => runPlatformPosts(ctx)],
    ["parceiros", () => runPartnerPosts(ctx)],
    ["vencimentos", () => runStoreExpiryNotices(ctx)],
    ["limpeza", async () => {
      await ctx.db.query("DELETE FROM login_tokens WHERE expires_at < $1", [new Date(now.getTime() - 86_400_000)]);
      await ctx.db.query("DELETE FROM panel_sessions WHERE expires_at < $1", [now]);
      await ctx.db.query("DELETE FROM outbox WHERE status IN ('enviado','bloqueado') AND created_at < $1", [new Date(now.getTime() - 30 * 86_400_000)]);
      await ctx.db.query("DELETE FROM owner_sessions WHERE expires_at < $1", [now]);
      await ctx.db.query("DELETE FROM owner_setup_tokens WHERE expires_at < $1", [new Date(now.getTime() - 86_400_000)]);
      await ctx.db.query("DELETE FROM error_log WHERE created_at < $1", [new Date(now.getTime() - 30 * 86_400_000)]);
    }],
    ["sorteio", async () => {
      // domingo às 18h (São Paulo), uma vez por semana
      const p = spParts(now);
      const weekday = new Date(Date.UTC(+p.y, +p.m - 1, +p.d)).getUTCDay();
      if (weekday !== 0 || p.hh !== "18") return;
      const key = `${p.y}-${p.m}-${p.d}`;
      const ins = await ctx.db.query("INSERT INTO settings (k, v) VALUES ('ultimo_sorteio', $1) ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v WHERE settings.v <> EXCLUDED.v RETURNING k", [key]);
      if (!ins.length) return;
      const result = await runWeeklyDraw(ctx);
      const owner = await ctx.db.one<{ jid: string }>("SELECT jid FROM platform_users WHERE phone = $1", [ctx.config.ownerPhone]);
      if (owner) await sendText(ctx, ctx.db, CENTRAL, owner.jid, result, `sorteio-dono:${key}`);
    }],
  ];
  for (const [name, fn] of parts) {
    try { await fn(); } catch (e) { await recordError(ctx, `rotina:${name}`, e).catch(() => {}); }
  }
}

export function startJobs(ctx: AppCtx, everyMs = 60_000) {
  let busy = false;
  let current: Promise<void> | null = null;
  const tick = async () => {
    if (busy) return; busy = true;
    current = runJobsOnce(ctx).catch((e) => recordError(ctx, "rotinas", e)).finally(() => { busy = false; current = null; });
    await current;
  };
  const h = setInterval(() => void tick(), everyMs);
  const first = setTimeout(() => void tick(), 5_000);
  /** para de agendar e espera a rodada em andamento terminar (desligamento suave) */
  return async () => { clearInterval(h); clearTimeout(first); if (current) await current; };
}
