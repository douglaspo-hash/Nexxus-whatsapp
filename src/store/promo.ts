import type { AppCtx } from "../ctx.js";
import { CENTRAL } from "../ctx.js";
import type { Db } from "../db/db.js";
import { atTimeSP, DAY_MS, MIN_MS, spParts, startOfDaySP } from "../lib/format.js";
import { checkGroupPost, nextGroupSlot } from "../antiban.js";
import { enqueue, type OutPayload } from "../outbox.js";
import { isStoreActive, monthlyPriceCents, type StoreRow } from "../platform/platform.js";
import { PLATFORM_POSTS } from "../bot/texts.js";

export type PlanResult = { ok: true; scheduledFor: Date } | { ok: false; reason: "nao_membro" | "limite_diario" | "duplicado" };

/**
 * Agenda UM post em grupo respeitando os limites antiban fixos:
 *  - só em grupo onde o número é membro (nunca entra em grupo sozinho);
 *  - no máximo 3 posts por grupo por dia (dia de São Paulo);
 *  - intervalo aleatório de 3 a 8 min entre posts do mesmo número em grupos diferentes.
 * A sessão é travada (advisory lock) para dois agendamentos simultâneos não furarem o limite.
 */
export async function planGroupPost(ctx: AppCtx, input: {
  session: string; groupJid: string; scheduleId?: number; kind?: string; slotKey: string; payload: OutPayload; kindOut?: "text" | "image";
}): Promise<PlanResult> {
  const now = ctx.clock.now();
  return ctx.db.tx(async (db: Db) => {
    await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", ["promo:" + input.session]);
    const member = await db.one("SELECT 1 FROM wa_groups WHERE session = $1 AND jid = $2 AND is_member = true", [input.session, input.groupJid]);
    const dayStart = startOfDaySP(now);
    const cnt = await db.one<{ n: number }>(
      "SELECT COUNT(*)::int AS n FROM promo_posts WHERE session = $1 AND group_jid = $2 AND scheduled_for >= $3 AND scheduled_for < $4",
      [input.session, input.groupJid, dayStart, new Date(dayStart.getTime() + DAY_MS)]);
    const check = checkGroupPost({ isMember: !!member, postsToday: Number(cnt?.n ?? 0) });
    if (!check.ok) return check;
    const last = await db.one<{ t: Date | null }>("SELECT MAX(scheduled_for) AS t FROM promo_posts WHERE session = $1", [input.session]);
    const when = nextGroupSlot(last?.t ? new Date(last.t) : null, now, ctx.random());
    const ins = await db.query(
      `INSERT INTO promo_posts (session, group_jid, schedule_id, kind, slot_key, scheduled_for, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (session, group_jid, schedule_id, slot_key) DO NOTHING RETURNING id`,
      [input.session, input.groupJid, input.scheduleId ?? 0, input.kind ?? "agendado", input.slotKey, when, now]);
    if (!ins.length) return { ok: false, reason: "duplicado" } as const;
    await enqueue(ctx, db, {
      session: input.session, jid: input.groupJid, kind: input.payload.dataB64 ? "image" : "text",
      payload: { ...input.payload, promo: true }, notBefore: when, dedupeKey: `promo:${input.session}:${input.groupJid}:${input.scheduleId ?? 0}:${input.slotKey}`,
    });
    return { ok: true, scheduledFor: when } as const;
  });
}

const slotKeyFor = (now: Date, hhmm: string) => { const p = spParts(now); return `${p.y}-${p.m}-${p.d}T${hhmm}`; };

/** Agendamentos dos lojistas: dispara os horários que chegaram (janela de 15 min para recuperar atrasos). */
export async function runPromoSchedules(ctx: AppCtx) {
  const now = ctx.clock.now();
  const rows = await ctx.db.query<{ id: number; store_id: string; group_jid: string; text: string; image: Buffer | null; image_mime: string | null; times: string[] } & Pick<StoreRow, "expires_at" | "blocked">>(
    `SELECT ps.*, s.expires_at, s.blocked FROM promo_schedules ps JOIN stores s ON s.id = ps.store_id
     JOIN wa_groups g ON g.session = ps.store_id AND g.jid = ps.group_jid AND g.promo_enabled = true WHERE ps.active = true`);
  const results: PlanResult[] = [];
  for (const r of rows) {
    if (!isStoreActive(r, now)) continue;
    for (const t of r.times) {
      const at = atTimeSP(now, t);
      if (at > now || now.getTime() - at.getTime() > 15 * MIN_MS) continue;
      const payload: OutPayload = r.image ? { caption: r.text, dataB64: Buffer.from(r.image).toString("base64"), mime: r.image_mime || "image/jpeg" } : { text: r.text };
      results.push(await planGroupPost(ctx, { session: r.store_id, groupJid: r.group_jid, scheduleId: r.id, slotKey: slotKeyFor(now, t), payload }));
    }
  }
  return results;
}

/** Link wa.me do número central (para os posts). */
export async function centralLink(ctx: AppCtx, text = "oi"): Promise<string> {
  const s = await ctx.db.one<{ v: string }>("SELECT v FROM settings WHERE k = 'central_phone'");
  return s ? `https://wa.me/${s.v}?text=${encodeURIComponent(text)}` : ctx.config.publicUrl;
}

const PLATFORM_TIMES = ["09:00", "14:00", "20:00"];
const ROTATION = ["loja_nova", "oferta_do_dia", "compre_sem_medo", "planos", "sorteio"] as const;

/**
 * Posts automáticos da plataforma nos grupos em que o número CENTRAL já é membro.
 * Rodízio de modelos (loja nova, oferta do dia, sorteio, compre sem medo, planos) nos horários fixos,
 * sempre passando por planGroupPost (mesmos limites antiban).
 */
export async function runPlatformPosts(ctx: AppCtx) {
  const now = ctx.clock.now();
  // só grupos que o dono ligou no Painel do Dono → Grupos
  const groups = await ctx.db.query<{ jid: string }>("SELECT jid FROM wa_groups WHERE session = $1 AND is_member = true AND promo_enabled = true", [CENTRAL]);
  if (!groups.length) return [];
  const central = await centralLink(ctx, "Quero criar minha loja");
  const out: PlanResult[] = [];
  for (const [ti, t] of PLATFORM_TIMES.entries()) {
    const at = atTimeSP(now, t);
    if (at > now || now.getTime() - at.getTime() > 15 * MIN_MS) continue;
    const dayIdx = Math.floor(startOfDaySP(now).getTime() / DAY_MS);
    const kind = ROTATION[(dayIdx * PLATFORM_TIMES.length + ti) % ROTATION.length];
    const text = await platformPostText(ctx, kind, central, now);
    if (!text) continue;
    for (const g of groups) out.push(await planGroupPost(ctx, { session: CENTRAL, groupJid: g.jid, kind, slotKey: slotKeyFor(now, t), payload: { text } }));
  }
  return out;
}

async function platformPostText(ctx: AppCtx, kind: (typeof ROTATION)[number], central: string, now: Date): Promise<string | null> {
  if (kind === "compre_sem_medo") return PLATFORM_POSTS.compre_sem_medo(central);
  if (kind === "planos") return PLATFORM_POSTS.planos(central, ctx.config.trialDays, await monthlyPriceCents(ctx.db));
  if (kind === "sorteio") return PLATFORM_POSTS.sorteio(30, central);
  const listed = `s.listed_platform = true AND s.blocked = false AND s.expires_at > $1 AND s.wa_phone IS NOT NULL`;
  if (kind === "loja_nova") {
    const s = await ctx.db.one<{ name: string; wa_phone: string; n: number }>(
      `SELECT s.name, s.wa_phone, (SELECT COUNT(*) FROM products p WHERE p.store_id = s.id AND p.active)::int AS n FROM stores s
       WHERE ${listed} AND s.created_at > $2 ORDER BY s.created_at DESC LIMIT 1`, [now, new Date(now.getTime() - 7 * DAY_MS)]);
    return s && s.n > 0 ? PLATFORM_POSTS.loja_nova(s.name, s.n, `https://wa.me/${s.wa_phone}?text=oi`, central) : PLATFORM_POSTS.compre_sem_medo(central);
  }
  const p = await ctx.db.one<{ name: string; price_cents: number; store: string; wa_phone: string }>(
    `SELECT p.name, p.price_cents, s.name AS store, s.wa_phone FROM products p JOIN stores s ON s.id = p.store_id
     WHERE ${listed} AND p.active = true ORDER BY md5(p.id::text || $2) LIMIT 1`, [now, startOfDaySP(now).toISOString()]);
  return p ? PLATFORM_POSTS.oferta_do_dia(p.name, p.price_cents, p.store, `https://wa.me/${p.wa_phone}?text=oi`, central) : PLATFORM_POSTS.planos(central, ctx.config.trialDays, await monthlyPriceCents(ctx.db));
}

/** Parceiro da plataforma: 1 post por dia num grupo do lojista (consome 1 dos 3 posts diários daquele grupo). */
export async function runPartnerPosts(ctx: AppCtx) {
  const now = ctx.clock.now();
  const at = atTimeSP(now, "12:00");
  if (at > now || now.getTime() - at.getTime() > 15 * MIN_MS) return [];
  const central = await centralLink(ctx, "Quero criar minha loja");
  const stores = await ctx.db.query<{ id: string }>("SELECT id FROM stores WHERE partner = true AND blocked = false AND expires_at > $1", [now]);
  const out: PlanResult[] = [];
  for (const s of stores) {
    const g = await ctx.db.one<{ jid: string }>("SELECT jid FROM wa_groups WHERE session = $1 AND is_member = true AND promo_enabled = true ORDER BY md5(jid || $2) LIMIT 1", [s.id, now.toDateString()]);
    if (g) out.push(await planGroupPost(ctx, { session: s.id, groupJid: g.jid, kind: "parceiro", slotKey: slotKeyFor(now, "12:00"), payload: { text: PLATFORM_POSTS.compre_sem_medo(central) } }));
  }
  return out;
}
