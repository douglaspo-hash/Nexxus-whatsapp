import { BRAND } from "../brand.js";
import type { AppCtx } from "../ctx.js";
import { CENTRAL } from "../ctx.js";
import type { Db } from "../db/db.js";
import { randomToken, shortId } from "../lib/crypto.js";
import { DAY_MS, MIN_MS } from "../lib/format.js";
import { enqueue, sendText } from "../outbox.js";
import { T } from "../bot/texts.js";
import { logActivity, logEvent } from "../activity.js";
import { randomUUID } from "node:crypto";

export interface StoreRow {
  id: string; owner_phone: string; name: string; welcome: string | null; support_text: string | null;
  expires_at: Date; blocked: boolean; partner: boolean; listed_platform: boolean; wa_phone: string | null; wa_status: string;
  mp_token_enc: string | null; mp_webhook_secret_enc: string | null; hook_key: string; ai_enabled: boolean; cashback_pct: number;
  pix_key: string | null; pix_name: string | null; pix_city: string | null; pix_mode: string; footer: string | null;
  review_min_stars: number; created_at: Date; expiry_warned_for: Date | null;
}

export interface PlatformUser { phone: string; jid: string; name: string | null; ref_code: string; referred_by: string | null; trial_used: boolean }

export const isStoreActive = (s: Pick<StoreRow, "expires_at" | "blocked">, now: Date) => !s.blocked && new Date(s.expires_at).getTime() > now.getTime();

export async function getStore(db: Db, id: string) {
  return db.one<StoreRow>("SELECT * FROM stores WHERE id = $1", [id]);
}
export async function getStoreByOwner(db: Db, phone: string) {
  return db.one<StoreRow>("SELECT * FROM stores WHERE owner_phone = $1", [phone]);
}

/** Cria/atualiza a pessoa que falou com o número central. Só existe quem mandou mensagem primeiro. */
export async function touchPlatformUser(ctx: AppCtx, db: Db, input: { jid: string; phone: string; name?: string | null; refCode?: string | null }) {
  const now = ctx.clock.now();
  const existing = await db.one<PlatformUser>("SELECT * FROM platform_users WHERE phone = $1", [input.phone]);
  if (existing) {
    await db.query("UPDATE platform_users SET last_seen_at = $2, jid = $3, name = COALESCE($4, name) WHERE phone = $1", [input.phone, now, input.jid, input.name ?? null]);
    return { user: existing, isNew: false };
  }
  let referredBy: string | null = null;
  if (input.refCode) {
    const ref = await db.one<PlatformUser>("SELECT * FROM platform_users WHERE ref_code = $1", [input.refCode.toLowerCase()]);
    if (ref && ref.phone !== input.phone) referredBy = ref.ref_code;
  }
  const user = (await db.query<PlatformUser>(
    `INSERT INTO platform_users (phone, jid, name, ref_code, referred_by, created_at, last_seen_at)
     VALUES ($1,$2,$3,$4,$5,$6,$6) ON CONFLICT (phone) DO UPDATE SET last_seen_at = EXCLUDED.last_seen_at RETURNING *`,
    [input.phone, input.jid, input.name ?? null, "r" + shortId(7), referredBy, now],
  ))[0];
  return { user, isNew: true };
}

export async function createStore(ctx: AppCtx, db: Db, ownerPhone: string, name: string): Promise<StoreRow> {
  const now = ctx.clock.now();
  const exists = await getStoreByOwner(db, ownerPhone);
  if (exists) return exists;
  const id = shortId(8);
  const s = (await db.query<StoreRow>(
    `INSERT INTO stores (id, owner_phone, name, expires_at, hook_key, created_at) VALUES ($1,$2,$3,$4,$5,$4) RETURNING *`,
    [id, ownerPhone, name.slice(0, 40), now, randomToken(24)],
  ))[0];
  await logActivity(db, now, id, ownerPhone, "Loja criada");
  await logEvent(db, now, id, "loja_nova", { name });
  return s;
}

/** Soma dias: a partir de agora se já venceu, ou a partir do vencimento se ainda está ativa. */
export async function extendStore(db: Db, storeId: string, days: number, now: Date): Promise<Date> {
  const r = await db.one<{ expires_at: Date }>(
    `UPDATE stores SET expires_at = GREATEST(expires_at, $2::timestamptz) + make_interval(days => $3), expiry_warned_for = NULL
     WHERE id = $1 RETURNING expires_at`,
    [storeId, now, days],
  );
  if (!r) throw new Error("loja não encontrada");
  return new Date(r.expires_at);
}

export type TrialResult = { ok: true; expires: Date } | { ok: false; reason: "ja_usado" | "sem_loja" };

export async function startTrial(ctx: AppCtx, phone: string): Promise<TrialResult> {
  const now = ctx.clock.now();
  return ctx.db.tx(async (db) => {
    const u = await db.one("UPDATE platform_users SET trial_used = true WHERE phone = $1 AND trial_used = false RETURNING phone", [phone]);
    if (!u) return { ok: false, reason: "ja_usado" } as const;
    const s = await getStoreByOwner(db, phone);
    if (!s) throw new Error("sem loja");
    const expires = await extendStore(db, s.id, ctx.config.trialDays, now);
    await db.query("INSERT INTO subscriptions (store_id, phone, days, amount_cents, source, created_at) VALUES ($1,$2,$3,0,'teste',$4)", [s.id, phone, ctx.config.trialDays, now]);
    await logActivity(db, now, s.id, phone, "Teste grátis ativado");
    return { ok: true, expires } as const;
  });
}

/** Preço do plano de 30 dias ativo (para "a partir de R$ X/mês"); null se não houver. */
export async function monthlyPriceCents(db: Db): Promise<number | null> {
  const r = await db.one<{ price_cents: number }>("SELECT price_cents FROM plans WHERE active = true AND days = 30 ORDER BY price_cents LIMIT 1");
  return r?.price_cents ?? null;
}

export async function listPlans(db: Db) {
  return db.query<{ id: number; name: string; days: number; price_cents: number; label: string | null }>(
    "SELECT id, name, days, price_cents, label FROM plans WHERE active = true ORDER BY sort, id",
  );
}

export type CouponResult =
  | { kind: "dias"; expires: Date }
  | { kind: "pct"; pct: number; code: string }
  | { kind: "invalido" };

/** Cupom de plano: dias grátis (resgate direto) ou % de desconto (vale no próximo Pix). */
export async function redeemPlanCoupon(ctx: AppCtx, phone: string, rawCode: string): Promise<CouponResult> {
  const code = rawCode.trim().toUpperCase();
  const now = ctx.clock.now();
  return ctx.db.tx(async (db) => {
    const c = await db.one<{ code: string; pct: number | null; bonus_days: number | null; max_uses: number | null; uses: number; expires_at: Date | null; active: boolean }>(
      "SELECT * FROM plan_coupons WHERE code = $1 FOR UPDATE", [code]);
    if (!c || !c.active || (c.expires_at && new Date(c.expires_at) <= now) || (c.max_uses != null && c.uses >= c.max_uses)) return { kind: "invalido" } as const;
    const used = await db.one("SELECT 1 FROM plan_coupon_redemptions WHERE code = $1 AND phone = $2", [code, phone]);
    if (used) return { kind: "invalido" } as const;
    if (c.bonus_days) {
      const s = await getStoreByOwner(db, phone);
      if (!s) return { kind: "invalido" } as const;
      await db.query("INSERT INTO plan_coupon_redemptions (code, phone, created_at) VALUES ($1,$2,$3)", [code, phone, now]);
      await db.query("UPDATE plan_coupons SET uses = uses + 1 WHERE code = $1", [code]);
      const expires = await extendStore(db, s.id, c.bonus_days, now);
      await db.query("INSERT INTO subscriptions (store_id, phone, days, amount_cents, source, created_at) VALUES ($1,$2,$3,0,'cupom',$4)", [s.id, phone, c.bonus_days, now]);
      await logActivity(db, now, s.id, phone, `Cupom ${code} resgatado (+${c.bonus_days} dias)`);
      return { kind: "dias", expires } as const;
    }
    return { kind: "pct", pct: c.pct!, code } as const;
  });
}

/** Gera o Pix de um plano no Mercado Pago DO DONO da plataforma. */
export async function createPlanOrder(ctx: AppCtx, phone: string, planId: number, couponCode?: string | null) {
  const now = ctx.clock.now();
  const store = await getStoreByOwner(ctx.db, phone);
  if (!store) throw new Error("sem loja");
  const plan = await ctx.db.one<{ id: number; name: string; days: number; price_cents: number }>("SELECT * FROM plans WHERE id = $1 AND active = true", [planId]);
  if (!plan) throw new Error("plano inválido");
  let amount = plan.price_cents;
  let coupon: string | null = null;
  if (couponCode) {
    const c = await ctx.db.one<{ pct: number | null; max_uses: number | null; uses: number; active: boolean; expires_at: Date | null }>(
      "SELECT * FROM plan_coupons WHERE code = $1", [couponCode]);
    const used = await ctx.db.one("SELECT 1 FROM plan_coupon_redemptions WHERE code = $1 AND phone = $2", [couponCode, phone]);
    if (c?.pct && c.active && !used && (c.max_uses == null || c.uses < c.max_uses) && (!c.expires_at || new Date(c.expires_at) > now)) {
      amount = Math.max(1, Math.round(plan.price_cents * (100 - c.pct) / 100));
      coupon = couponCode;
    }
  }
  const id = randomUUID();
  const expires = new Date(now.getTime() + ctx.config.pixMinutes * MIN_MS);
  await ctx.db.query(
    `INSERT INTO platform_orders (id, phone, store_id, plan_id, days, amount_cents, coupon, created_at, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [id, phone, store.id, plan.id, plan.days, amount, coupon, now, expires],
  );
  const pix = await ctx.mp.createPix(ctx.config.platformMpAccessToken, {
    amountCents: amount,
    description: `${BRAND.name} · Plano ${plan.name}`,
    externalReference: "plano:" + id,
    notificationUrl: `${ctx.config.publicUrl}/webhooks/mp/plataforma`,
    expiresAt: expires,
    payerEmail: `lojista${phone}@${BRAND.emailDomain}`,
    idempotencyKey: id,
  });
  await ctx.db.query("UPDATE platform_orders SET pay_id = $2, copia_cola = $3 WHERE id = $1", [id, pix.id, pix.qrCode]);
  return { orderId: id, plan, amount, pix };
}

export type ConfirmResult = "confirmado" | "ja_processado" | "nao_aprovado" | "desconhecido" | "valor_incorreto";

/**
 * Confirma pagamento de plano. Idempotente: a troca pendente→pago só acontece uma vez,
 * então webhooks repetidos não somam dias em dobro.
 */
export async function confirmPlatformPayment(ctx: AppCtx, payId: string): Promise<ConfirmResult> {
  const order = await ctx.db.one<{ id: string; status: string; amount_cents: number }>("SELECT * FROM platform_orders WHERE pay_id = $1", [payId]);
  if (!order) return "desconhecido";
  if (order.status === "pago") return "ja_processado";
  const p = await ctx.mp.getPayment(ctx.config.platformMpAccessToken, payId);
  if (p.status !== "approved") return "nao_aprovado";
  if (p.externalReference !== "plano:" + order.id || p.transactionAmountCents < order.amount_cents) {
    await logEvent(ctx.db, ctx.clock.now(), null, "alerta", { msg: `Pagamento de plano ${payId} com valor/referência divergente` });
    return "valor_incorreto";
  }
  const now = ctx.clock.now();
  return ctx.db.tx(async (db) => {
    const o = await db.one<{ id: string; phone: string; store_id: string; plan_id: number; days: number; amount_cents: number; coupon: string | null }>(
      "UPDATE platform_orders SET status = 'pago', paid_at = $2 WHERE pay_id = $1 AND status <> 'pago' RETURNING *", [payId, now]);
    if (!o) return "ja_processado" as const;
    const expires = await extendStore(db, o.store_id, o.days, now);
    await db.query(
      "INSERT INTO subscriptions (store_id, phone, plan_id, days, amount_cents, platform_order_id, source, created_at) VALUES ($1,$2,$3,$4,$5,$6,'pix',$7)",
      [o.store_id, o.phone, o.plan_id, o.days, o.amount_cents, o.id, now],
    );
    if (o.coupon) {
      await db.query("INSERT INTO plan_coupon_redemptions (code, phone, created_at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING", [o.coupon, o.phone, now]);
      await db.query("UPDATE plan_coupons SET uses = uses + 1 WHERE code = $1", [o.coupon]);
    }
    await logActivity(db, now, o.store_id, o.phone, `Plano pago (+${o.days} dias)`);
    const u = await db.one<PlatformUser>("SELECT * FROM platform_users WHERE phone = $1", [o.phone]);
    if (u) await sendText(ctx, db, CENTRAL, u.jid, T.planPaid(expires), `plano-pago:${o.id}`);
    // Indique e ganhe: +N dias para quem indicou, só na primeira assinatura paga
    if (u?.referred_by) {
      const first = await db.one("UPDATE platform_users SET referral_rewarded = true WHERE phone = $1 AND referral_rewarded = false RETURNING phone", [o.phone]);
      if (first) {
        const ref = await db.one<PlatformUser>("SELECT * FROM platform_users WHERE ref_code = $1", [u.referred_by]);
        const refStore = ref && (await getStoreByOwner(db, ref.phone));
        if (ref && refStore) {
          const bonus = ctx.config.referralBonusDays;
          const exp2 = await extendStore(db, refStore.id, bonus, now);
          await db.query("INSERT INTO subscriptions (store_id, phone, days, amount_cents, source, created_at) VALUES ($1,$2,$3,0,'indicacao',$4)", [refStore.id, ref.phone, bonus, now]);
          await sendText(ctx, db, CENTRAL, ref.jid, T.referralReward(bonus, exp2), `indicacao:${o.phone}`);
        }
      }
    }
    return "confirmado" as const;
  });
}

/** Aviso 1 dia antes de vencer e aviso de pausa. Um aviso por vencimento. */
export async function runStoreExpiryNotices(ctx: AppCtx) {
  const now = ctx.clock.now();
  const soon = new Date(now.getTime() + DAY_MS);
  const rows = await ctx.db.query<StoreRow & { jid: string }>(
    `SELECT s.*, u.jid FROM stores s JOIN platform_users u ON u.phone = s.owner_phone
     WHERE s.blocked = false AND s.expires_at <= $1 AND (s.expiry_warned_for IS NULL OR s.expiry_warned_for <> s.expires_at)
       AND s.expires_at > $2`,
    [soon, new Date(now.getTime() - 2 * DAY_MS)],
  );
  for (const s of rows) {
    const claimed = await ctx.db.one("UPDATE stores SET expiry_warned_for = expires_at WHERE id = $1 AND (expiry_warned_for IS NULL OR expiry_warned_for <> expires_at) RETURNING id", [s.id]);
    if (!claimed) continue;
    const exp = new Date(s.expires_at);
    const text = exp > now ? T.expiryWarning(s.name, exp) : T.storePaused(s.name);
    await enqueue(ctx, ctx.db, { session: CENTRAL, jid: s.jid, kind: "text", payload: { text }, dedupeKey: `vence:${s.id}:${exp.toISOString()}` });
  }
}
