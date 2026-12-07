import type { AppCtx } from "../ctx.js";
import { CENTRAL } from "../ctx.js";
import type { InboundMessage } from "../wa/transport.js";
import { BRAND } from "../brand.js";
import { T, SEP } from "./texts.js";
import { getConversation, norm, setConversation, type ConvState } from "./conversation.js";
import { enqueue, sendText } from "../outbox.js";
import {
  createPlanOrder, createStore, extendStore, getStoreByOwner, isStoreActive, listPlans, monthlyPriceCents, redeemPlanCoupon, startTrial, touchPlatformUser,
} from "../platform/platform.js";
import { createLoginLink } from "../web/auth.js";
import { brl, daysLeft, DAY_MS, fmtDate, fmtDateTime, onlyDigits, parseBRL, startOfDaySP } from "../lib/format.js";
import { approveManualOrder } from "../store/orders.js";
import { logActivity, logEvent } from "../activity.js";
import { deliverNotices } from "./notices.js";
import { centralLink } from "../store/promo.js";

export const REF_RE = /indica(?:c|ç)(?:a|ã)o\s*[:#]?\s*(r[a-z0-9]{4,12})/i;

/** Mensagem recebida no número central (construtor de lojas). */
export async function handleCentral(ctx: AppCtx, msg: InboundMessage): Promise<unknown> {
  const now = ctx.clock.now();
  const phone = msg.phone || onlyDigits(msg.jid.split("@")[0]);
  const refCode = REF_RE.exec(msg.text)?.[1] ?? null;
  const { user } = await touchPlatformUser(ctx, ctx.db, { jid: msg.jid, phone, name: msg.pushName, refCode });
  const isOwner = phone === ctx.config.ownerPhone;
  const reply = (text: string) => sendText(ctx, ctx.db, CENTRAL, msg.jid, text);
  const store = await getStoreByOwner(ctx.db, phone);
  await deliverNotices(ctx, CENTRAL, msg.jid, store ? ["todos", "lojistas"] : ["todos"]);

  const conv = await getConversation(ctx.db, CENTRAL, msg.jid);
  const st: ConvState = conv?.state ?? {};
  const setState = (s: ConvState) => setConversation(ctx.db, CENTRAL, msg.jid, s, now);
  const raw = msg.text.trim();
  const t = norm(raw);
  const words = t.split(/\s+/);

  const showMenu = async () => {
    const users = (await ctx.db.one<{ n: number }>("SELECT COUNT(*)::int AS n FROM platform_users"))!.n;
    await setState({ step: "menu" });
    await reply(T.mainMenu({ users, hasStore: !!store, isOwner, trialDays: ctx.config.trialDays, monthlyCents: await monthlyPriceCents(ctx.db), intro: ctx.config.menuIntro }));
  };
  const showPlans = async (couponPct?: number, coupon?: string) => {
    const plans = await listPlans(ctx.db);
    await setState({ step: "plans", coupon: coupon ?? st.coupon ?? null, couponPct: couponPct ?? st.couponPct ?? null });
    await reply(T.plans(plans, couponPct ?? st.couponPct ?? undefined));
  };
  const showMyStore = async () => {
    const s = await getStoreByOwner(ctx.db, phone);
    if (!s) { await setState({ step: "store_name" }); return reply(T.askStoreName); }
    const sales = (await ctx.db.one<{ n: number; v: number }>(
      "SELECT COUNT(*)::int AS n, COALESCE(SUM(total_cents),0)::int AS v FROM orders WHERE store_id = $1 AND status IN ('entregue','sem_estoque')", [s.id]))!;
    const pix = s.mp_token_enc ? "⚡ automático (Mercado Pago)" : s.pix_key ? "🔑 na chave (aprovação manual)" : `⚠️ não configurado (configure na ${BRAND.storeHubName})`;
    await setState({ step: "my_store" });
    return reply(T.myStore({
      name: s.name, waPhone: s.wa_phone, waStatus: s.wa_status, active: isStoreActive(s, now), blocked: s.blocked, expires: new Date(s.expires_at),
      days: daysLeft(new Date(s.expires_at), now), pix, salesCount: sales.n, salesCents: sales.v, partner: s.partner, listed: s.listed_platform,
    }));
  };
  const showReferral = async () => {
    const joined = (await ctx.db.one<{ n: number }>("SELECT COUNT(*)::int AS n FROM platform_users WHERE referred_by = $1", [user.ref_code]))!.n;
    const subs = (await ctx.db.one<{ n: number }>("SELECT COUNT(*)::int AS n FROM platform_users WHERE referred_by = $1 AND referral_rewarded = true", [user.ref_code]))!.n;
    const link = await centralLink(ctx, `Quero criar minha loja (indicação ${user.ref_code})`);
    await setState({ step: "referral" });
    return reply(T.referral(link, joined, subs, ctx.config.referralBonusDays));
  };
  const choosePlan = async (idx: number) => {
    if (!store) { await reply(T.needStoreFirst); return showMenu(); }
    const plans = await listPlans(ctx.db);
    const plan = plans[idx - 1];
    if (!plan) return reply(T.unknown);
    try {
      const r = await createPlanOrder(ctx, phone, plan.id, st.coupon ?? null);
      await enqueue(ctx, ctx.db, { session: CENTRAL, jid: msg.jid, kind: "image", payload: { dataB64: r.pix.qrBase64, mime: "image/png", caption: T.planPix(plan.name, r.amount) } });
      await reply(r.pix.qrCode);
      await setState({ step: "menu" });
    } catch (e) {
      ctx.log.error({ err: String(e) }, "falha ao gerar Pix de plano");
      await reply(T.pixFailed);
    }
  };

  // ── Comandos do dono da plataforma ──
  if (isOwner && (await ownerCommand(ctx, raw, t, words, reply, setState, st))) return;

  // ── Comandos diretos (funcionam de qualquer tela) ──
  if (words[0] === "aprovar" && words[1]) {
    if (!store) return void (await reply(T.approvedNotFound));
    const r = await approveManualOrder(ctx, store.id, words[1], "dono");
    return void (await reply(r === "aprovado" ? T.approvedOk(words[1].toUpperCase()) : T.approvedNotFound));
  }
  if (words[0] === "cupom" && words[1]) {
    const r = await redeemPlanCoupon(ctx, phone, words[1]);
    if (r.kind === "dias") { await reply(T.couponRedeemed(r.expires)); return showMenu(); }
    if (r.kind === "pct") { await reply(T.couponPctOk(r.pct)); return showPlans(r.pct, r.code); }
    return void (await reply(T.couponInvalid));
  }
  if (["menu", "oi", "ola", "inicio", "start", "comecar", "voltar"].includes(t) || refCode) return showMenu();
  if (["loja", "minha loja"].includes(t)) return showMyStore();
  if (["planos", "renovar", "plano"].includes(t)) return showPlans();
  if (["indicar", "indique", "indique e ganhe"].includes(t)) return showReferral();
  if (["avaliar"].includes(t)) { await setState({ step: "rate" }); return void (await reply(T.rateAsk)); }
  if (["suporte", "ajuda"].includes(t)) { await setState({ step: "support" }); return void (await reply(T.support(BRAND.supportContact || ctx.config.supportText))); }
  if (["painel", "central"].includes(t)) {
    if (!store) return void (await reply(T.needStoreFirst));
    return void (await reply(T.panelLink(await createLoginLink(ctx, store.id))));
  }

  const step = st.step ?? "menu";
  const n = /^\d{1,2}$/.test(t) ? Number(t) : null;

  switch (step) {
    case "store_name": {
      if (raw.length < 2 || raw.length > 40) return void (await reply(T.badStoreName));
      const s = await createStore(ctx, ctx.db, phone, raw);
      await setState({ step: "store_new_choice" });
      return void (await reply(T.storeCreatedChoose(s.name, ctx.config.trialDays)));
    }
    case "store_new_choice": {
      if (n === 1 && ctx.config.trialDays > 0) {
        const r = await startTrial(ctx, phone);
        if (!r.ok) { await reply(T.trialUsed); return showPlans(); }
        await setState({ step: "menu" });
        return void (await reply(T.trialStarted(r.expires)));
      }
      if (n === 2) return showPlans();
      return showMenu();
    }
    case "how":
      if (n === 1) return store ? showPlans() : (await setState({ step: "store_name" }), void (await reply(T.askStoreName)));
      return showMenu();
    case "plans":
      if (n && n >= 1) return choosePlan(n);
      return showMenu();
    case "referral":
      return showMenu();
    case "rate": {
      if (n && n >= 1 && n <= 5) {
        await ctx.db.query(
          "INSERT INTO reviews (phone, stars, created_at) VALUES ($1,$2,$3) ON CONFLICT (phone) DO UPDATE SET stars = EXCLUDED.stars, created_at = EXCLUDED.created_at",
          [phone, n, now]);
        await setState({ step: "rate_comment" });
        return void (await reply(T.rateThanks(n)));
      }
      return void (await reply(T.rateAsk));
    }
    case "rate_comment": {
      if (t !== "pular") await ctx.db.query("UPDATE reviews SET comment = $2 WHERE phone = $1", [phone, raw.slice(0, 500)]);
      await setState({ step: "menu" });
      return void (await reply(T.rateDone));
    }
    case "support": {
      if (n === 0) return showMenu();
      // repassa a dúvida ao dono da plataforma (que já conversa com o número central)
      const owner = await ctx.db.one<{ jid: string }>("SELECT jid FROM platform_users WHERE phone = $1", [ctx.config.ownerPhone]);
      if (owner && owner.jid !== msg.jid) await sendText(ctx, ctx.db, CENTRAL, owner.jid, `💬 *Suporte* · +${phone}${msg.pushName ? ` (${msg.pushName})` : ""}\n${raw.slice(0, 1000)}`);
      await logEvent(ctx.db, now, store?.id ?? null, "suporte", { phone });
      return void (await reply("✅ Recebido! Respondemos por aqui assim que possível. Digite *menu* para voltar."));
    }
    case "my_store": {
      if (!store) return showMenu();
      switch (n) {
        case 1: return void (await reply(T.openStore(store.wa_phone)));
        case 2: return void (await reply(T.panelLink(await createLoginLink(ctx, store.id))));
        case 3: return showPlans();
        case 4: await setState({ step: "partner" }); return void (await reply(T.partnerAsk));
        case 5: {
          const on = !store.listed_platform;
          await ctx.db.query("UPDATE stores SET listed_platform = $2 WHERE id = $1", [store.id, on]);
          await logActivity(ctx.db, now, store.id, phone, on ? "Ligou divulgação na plataforma" : "Desligou divulgação na plataforma");
          return void (await reply(on ? T.listedOn : T.listedOff));
        }
        case 6: await setState({ step: "change_number" }); return void (await reply(T.changeNumberAsk));
        default: return showMenu();
      }
    }
    case "partner": {
      if (!store) return showMenu();
      const on = n === 1;
      await ctx.db.query("UPDATE stores SET partner = $2 WHERE id = $1", [store.id, on]);
      await logActivity(ctx.db, now, store.id, phone, on ? "Aceitou Parceiro" : "Recusou Parceiro");
      await setState({ step: "menu" });
      return void (await reply(on ? T.partnerOn : T.partnerOff));
    }
    case "change_number": {
      if (store && n === 1) {
        await ctx.db.query("UPDATE stores SET wa_status = 'desconectado', wa_phone = NULL, wa_status_at = $2 WHERE id = $1", [store.id, now]);
        await ctx.db.query("DELETE FROM wa_auth WHERE session = $1", [store.id]);
        await ctx.wa.logout?.(store.id);
        await logEvent(ctx.db, now, store.id, "trocar_numero", {});
        await logActivity(ctx.db, now, store.id, phone, "Desconectou o número da loja (trocar número)");
        await setState({ step: "menu" });
        return void (await reply(T.changeNumberDone));
      }
      return showMyStore();
    }
    case "menu":
    default: {
      switch (n) {
        case 1: return showMyStore();
        case 2: return store ? showPlans() : (await setState({ step: "store_name" }), void (await reply(T.askStoreName)));
        case 3: await setState({ step: "how" }); return void (await reply(T.howItWorks(ctx.config.trialDays)));
        case 4: return showReferral();
        case 5: await setState({ step: "rate" }); return void (await reply(T.rateAsk));
        case 6: await setState({ step: "support" }); return void (await reply(T.support(BRAND.supportContact || ctx.config.supportText)));
        case 7:
          if (!store) return showMenu();
          return void (await reply(T.panelLink(await createLoginLink(ctx, store.id))));
        case 9: if (isOwner) return void (await adminPanel(ctx, reply, setState)); return showMenu();
        case 0: return showMenu();
        default:
          if (step === "menu" && conv) return void (await reply(T.unknown));
          return showMenu();
      }
    }
  }
}

// ───────────────────────── Painel admin (dono da plataforma) ─────────────────────────

export async function adminMetrics(ctx: AppCtx) {
  const now = ctx.clock.now();
  const day = startOfDaySP(now);
  const month = new Date(day); // início do mês em SP
  month.setTime(startOfDaySP(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 15))).getTime());
  const q = async (sql: string, p: unknown[] = []) => (await ctx.db.one<any>(sql, p))!;
  const [salesToday, platToday, platMonth, platTotal, newStores, active, total, users, pending, unpaid24, openHuman, humanToday, aiToday, salesTotal] = await Promise.all([
    q("SELECT COUNT(*)::int AS n, COALESCE(SUM(total_cents),0)::int AS v FROM orders WHERE status IN ('entregue','sem_estoque') AND delivered_at >= $1", [day]),
    q("SELECT COUNT(*)::int AS n, COALESCE(SUM(amount_cents),0)::int AS v FROM subscriptions WHERE created_at >= $1 AND source = 'pix'", [day]),
    q("SELECT COUNT(*)::int AS n, COALESCE(SUM(amount_cents),0)::int AS v FROM subscriptions WHERE created_at >= $1 AND source = 'pix'", [month]),
    q("SELECT COUNT(*)::int AS n, COALESCE(SUM(amount_cents),0)::int AS v FROM subscriptions WHERE source = 'pix'"),
    q("SELECT COUNT(*)::int AS n FROM stores WHERE created_at >= $1", [day]),
    q("SELECT COUNT(*)::int AS n FROM stores WHERE expires_at > $1 AND blocked = false", [now]),
    q("SELECT COUNT(*)::int AS n FROM stores"),
    q("SELECT COUNT(*)::int AS n FROM platform_users"),
    q("SELECT COUNT(*)::int AS n FROM orders WHERE status = 'pendente' AND expires_at > $1", [now]),
    q("SELECT COUNT(*)::int AS n FROM orders WHERE status = 'expirado' AND created_at >= $1", [new Date(now.getTime() - DAY_MS)]),
    q("SELECT COUNT(*)::int AS n FROM conversations WHERE human_until > $1", [now]),
    q("SELECT COUNT(*)::int AS n FROM events WHERE kind = 'atendimento_humano' AND created_at >= $1", [day]),
    q("SELECT COUNT(*)::int AS n FROM events WHERE kind = 'ia_resposta' AND created_at >= $1", [day]),
    q("SELECT COALESCE(SUM(total_cents),0)::int AS v FROM orders WHERE status IN ('entregue','sem_estoque')"),
  ]);
  return { salesToday, platToday, platMonth, platTotal, newStores, active, total, users, pending, unpaid24, openHuman, humanToday, aiToday, salesTotal };
}

async function adminPanel(ctx: AppCtx, reply: (t: string) => Promise<unknown>, setState: (s: ConvState) => Promise<void>) {
  const m = await adminMetrics(ctx);
  await setState({ step: "admin" });
  await reply([
    "👑 *Painel da plataforma*",
    `👥 Usuários no bot: ${m.users.n}`,
    "",
    `🛒 Vendas das lojas hoje: *${brl(m.salesToday.v)}* (${m.salesToday.n})`,
    `🛒 Vendido pelas lojas (total): ${brl(m.salesTotal.v)}`,
    `💰 Faturamento da plataforma hoje: *${brl(m.platToday.v)}* (${m.platToday.n})`,
    `📅 Este mês: *${brl(m.platMonth.v)}* (${m.platMonth.n})`,
    `🏦 Total: ${brl(m.platTotal.v)} (${m.platTotal.n})`,
    "",
    `🆕 Lojas novas hoje: ${m.newStores.n}`,
    `🏪 Lojas ativas: *${m.active.n}* de ${m.total.n}`,
    `⏳ Pedidos pendentes (Pix válido): ${m.pending.n}`,
    `⌛ Não pagos em 24 h: ${m.unpaid24.n}`,
    `🙋 Atendimentos abertos: ${m.openHuman.n} · humanos hoje: ${m.humanToday.n}`,
    `🧠 Respostas da IA hoje: ${m.aiToday.n} de ${ctx.config.aiDailyQuota} (${ctx.ai.enabled ? "ligada" : "desligada"})`,
    `Pix da plataforma: ${ctx.config.platformMpAccessToken ? "✅" : "⚠️ sem Mercado Pago"}`,
    SEP,
    "*1* 🏪 Lojas",
    "*2* 🧾 Últimos pagamentos",
    "*3* 📢 Aviso p/ lojistas",
    "*4* 📢 Aviso p/ todos",
    "*5* 💎 Planos e cupons",
    "*6* 🔄 Atualizar",
    "*0* ⬅️ Menu",
  ].join("\n"));
}

const ADMIN_HELP = [
  "*Comandos de moderação:*",
  "liberar ID dias · bloquear ID · desbloquear ID",
  "preco ID valor · plano ID on|off",
  "cupom CODIGO 50 [max_usos] · cupomdias CODIGO dias [max_usos] · delcupom CODIGO",
  "sorteio (sorteia 30 dias entre quem indicou nesta semana)",
].join("\n");

async function ownerCommand(ctx: AppCtx, raw: string, t: string, w: string[], reply: (t: string) => Promise<unknown>, setState: (s: ConvState) => Promise<void>, st: ConvState): Promise<boolean> {
  const now = ctx.clock.now();
  const audit = (text: string, storeId: string | null = null) => logEvent(ctx.db, now, storeId, "moderacao", { text });
  if (t === "admin") { await adminPanel(ctx, reply, setState); return true; }
  if (w[0] === "liberar" && w[1] && /^\d+$/.test(w[2] ?? "")) {
    const s = await ctx.db.one("SELECT id FROM stores WHERE id = $1", [w[1]]);
    if (!s) { await reply("Loja não encontrada."); return true; }
    const exp = await extendStore(ctx.db, w[1], Number(w[2]), now);
    await ctx.db.query("INSERT INTO subscriptions (store_id, phone, days, amount_cents, source, created_at) SELECT id, owner_phone, $2, 0, 'admin', $3 FROM stores WHERE id = $1", [w[1], Number(w[2]), now]);
    await audit(`liberar ${w[1]} ${w[2]}`, w[1]);
    await reply(`✅ Loja ${w[1]} liberada até ${fmtDate(exp)}.`); return true;
  }
  if ((w[0] === "bloquear" || w[0] === "desbloquear") && w[1]) {
    const r = await ctx.db.query("UPDATE stores SET blocked = $2 WHERE id = $1 RETURNING id", [w[1], w[0] === "bloquear"]);
    await audit(`${w[0]} ${w[1]}`, r.length ? w[1] : null);
    await reply(r.length ? `✅ Loja ${w[1]} ${w[0] === "bloquear" ? "bloqueada" : "desbloqueada"}.` : "Loja não encontrada."); return true;
  }
  if (w[0] === "preco" && /^\d+$/.test(w[1] ?? "") && w[2]) {
    const cents = parseBRL(w[2]);
    if (!cents) { await reply("Valor inválido."); return true; }
    await ctx.db.query("UPDATE plans SET price_cents = $2 WHERE id = $1", [Number(w[1]), cents]);
    await audit(`preco ${w[1]} ${w[2]}`);
    await reply(`✅ Plano ${w[1]} agora custa ${brl(cents)}.`); return true;
  }
  if (w[0] === "plano" && /^\d+$/.test(w[1] ?? "") && (w[2] === "on" || w[2] === "off")) {
    await ctx.db.query("UPDATE plans SET active = $2 WHERE id = $1", [Number(w[1]), w[2] === "on"]);
    await audit(`plano ${w[1]} ${w[2]}`);
    await reply(`✅ Plano ${w[1]} ${w[2] === "on" ? "visível" : "oculto"}.`); return true;
  }
  if (w[0] === "cupom" && w[1] && /^\d+$/.test(w[2] ?? "")) {
    const pct = Number(w[2]);
    if (pct < 1 || pct > 99) { await reply("Desconto deve ser de 1 a 99%."); return true; }
    await ctx.db.query("INSERT INTO plan_coupons (code, pct, max_uses) VALUES ($1,$2,$3) ON CONFLICT (code) DO UPDATE SET pct = EXCLUDED.pct, bonus_days = NULL, max_uses = EXCLUDED.max_uses, active = true",
      [w[1].toUpperCase(), pct, w[3] ? Number(w[3]) : null]);
    await audit(`cupom ${w[1].toUpperCase()} ${pct}%`);
    await reply(`✅ Cupom ${w[1].toUpperCase()} −${pct}% salvo.`); return true;
  }
  if (w[0] === "cupomdias" && w[1] && /^\d+$/.test(w[2] ?? "")) {
    await ctx.db.query("INSERT INTO plan_coupons (code, bonus_days, max_uses) VALUES ($1,$2,$3) ON CONFLICT (code) DO UPDATE SET bonus_days = EXCLUDED.bonus_days, pct = NULL, max_uses = EXCLUDED.max_uses, active = true",
      [w[1].toUpperCase(), Number(w[2]), w[3] ? Number(w[3]) : null]);
    await audit(`cupomdias ${w[1].toUpperCase()} ${w[2]}`);
    await reply(`✅ Cupom ${w[1].toUpperCase()} (+${w[2]} dias grátis) salvo.`); return true;
  }
  if (w[0] === "delcupom" && w[1]) {
    await ctx.db.query("UPDATE plan_coupons SET active = false WHERE code = $1", [w[1].toUpperCase()]);
    await audit(`delcupom ${w[1].toUpperCase()}`);
    await reply(`🗑 Cupom ${w[1].toUpperCase()} desativado.`); return true;
  }
  if (t === "sorteio") { await reply(await runWeeklyDraw(ctx)); return true; }

  if (st.step === "admin_notice") {
    if (t === "0") { await adminPanel(ctx, reply, setState); return true; }
    await ctx.db.query("INSERT INTO notices (session, audience, text, expires_at, created_at) VALUES ($1,$2,$3,$4,$5)",
      [CENTRAL, st.audience, raw.slice(0, 1500), new Date(now.getTime() + 7 * DAY_MS), now]);
    await audit(`aviso ${st.audience}`);
    await setState({ step: "admin" });
    await reply("✅ Aviso salvo. Para não arriscar banimento, ele *não* é disparado em massa: cada pessoa recebe na próxima vez que falar com o bot (vale por 7 dias).");
    return true;
  }
  if (st.step === "admin") {
    switch (t) {
      case "1": {
        const ls = await ctx.db.query<{ id: string; name: string; wa_phone: string | null; expires_at: Date; blocked: boolean }>("SELECT id, name, wa_phone, expires_at, blocked FROM stores ORDER BY created_at DESC LIMIT 20");
        await setState({ step: "admin", sub: true });
        await reply(["🏪 *Lojas*", "", ...ls.map((l) => `${l.blocked ? "🚫" : new Date(l.expires_at) > now ? "✅" : "⛔"} ${l.id} ${l.name} · ${l.wa_phone ? "+" + l.wa_phone : "sem número"} · até ${fmtDate(new Date(l.expires_at))}`), ls.length ? "" : "Nenhuma loja ainda.", ADMIN_HELP, "", "*0* ⬅️ Painel"].join("\n"));
        return true;
      }
      case "2": {
        const ps = await ctx.db.query<{ created_at: Date; name: string; source: string; days: number; amount_cents: number }>(
          "SELECT sb.created_at, s.name, sb.source, sb.days, sb.amount_cents FROM subscriptions sb JOIN stores s ON s.id = sb.store_id ORDER BY sb.id DESC LIMIT 15");
        const label = (x: { source: string; days: number }) => ({ pix: "Plano", teste: "Teste grátis", cupom: `Cupom ${x.days} dias grátis`, indicacao: "Indicação", admin: "Liberado pelo admin" } as Record<string, string>)[x.source] ?? x.source;
        await setState({ step: "admin", sub: true });
        await reply(["🧾 *Últimos pagamentos*", "", ...(ps.length ? ps.map((p) => `${fmtDateTime(new Date(p.created_at))} · ${p.name} · ${label(p)} · ${brl(p.amount_cents)}`) : ["Nenhum ainda."]), "", "*0* ⬅️ Painel"].join("\n"));
        return true;
      }
      case "3": case "4":
        await setState({ step: "admin_notice", audience: t === "3" ? "lojistas" : "todos" });
        await reply(`📢 Escreva o aviso para *${t === "3" ? "lojistas" : "todos"}* (ou *0* para cancelar).`);
        return true;
      case "5": {
        const plans = await ctx.db.query<{ id: number; name: string; days: number; price_cents: number; active: boolean }>("SELECT * FROM plans ORDER BY sort, id");
        const cs = await ctx.db.query<{ code: string; pct: number | null; bonus_days: number | null; uses: number; max_uses: number | null }>("SELECT * FROM plan_coupons WHERE active = true ORDER BY code LIMIT 60");
        await setState({ step: "admin", sub: true });
        await reply(["💎 *Planos*", ...plans.map((p) => `${p.id}. ${p.name} · ${p.days} dias · ${brl(p.price_cents)}${p.active ? "" : " (oculto)"}`), "", "🏷 *Cupons:* " + (cs.map((c) => `${c.code} ${c.pct ? `−${c.pct}%` : `+${c.bonus_days}d`} ${c.uses}/${c.max_uses ?? "∞"}`).join(" · ") || "nenhum"), "", ADMIN_HELP, "", "*0* ⬅️ Painel"].join("\n"));
        return true;
      }
      case "6": await adminPanel(ctx, reply, setState); return true;
      case "0":
        // nas sublistas (Lojas, Pagamentos, Planos) o "0" diz "⬅️ Painel": volta ao painel admin
        if (st.sub) { await adminPanel(ctx, reply, setState); return true; }
        return false; // no painel, "0" volta ao menu principal
      default: return false;
    }
  }
  return false;
}

/** Sorteio semanal: 1 chance por pessoa que entrou pelo link na semana. Prêmio: 30 dias. */
export async function runWeeklyDraw(ctx: AppCtx): Promise<string> {
  const now = ctx.clock.now();
  const since = new Date(now.getTime() - 7 * DAY_MS);
  const tickets = await ctx.db.query<{ ref: string }>("SELECT referred_by AS ref FROM platform_users WHERE referred_by IS NOT NULL AND created_at >= $1", [since]);
  if (!tickets.length) return "🎁 Sem indicações nesta semana: nenhum ganhador.";
  const winRef = tickets[Math.floor(ctx.random() * tickets.length)].ref;
  const winner = await ctx.db.one<{ phone: string; jid: string; name: string | null }>("SELECT * FROM platform_users WHERE ref_code = $1", [winRef]);
  const store = winner && (await getStoreByOwner(ctx.db, winner.phone));
  if (!winner || !store) return "🎁 O sorteado não tem loja ativa. Rode de novo.";
  const exp = await extendStore(ctx.db, store.id, 30, now);
  await ctx.db.query("INSERT INTO subscriptions (store_id, phone, days, amount_cents, source, created_at) VALUES ($1,$2,30,0,'admin',$3)", [store.id, winner.phone, now]);
  await sendText(ctx, ctx.db, CENTRAL, winner.jid, `🏆 Você ganhou o sorteio semanal! *+30 dias grátis*. Sua loja vale até *${fmtDate(exp)}*.`, `sorteio:${winner.phone}:${startOfDaySP(now).toISOString()}`);
  await logEvent(ctx.db, now, store.id, "moderacao", { text: `sorteio: ${winner.phone}` });
  const chances = tickets.filter((x) => x.ref === winRef).length;
  return `🎉 Ganhador(a): *${winner.name || "+" + winner.phone}* (loja ${store.id}) com ${chances} indicação(ões). Levou 30 dias grátis.`;
}
