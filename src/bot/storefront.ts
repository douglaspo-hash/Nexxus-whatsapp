import type { AppCtx } from "../ctx.js";
import { CENTRAL } from "../ctx.js";
import type { InboundMessage } from "../wa/transport.js";
import { BRAND } from "../brand.js";
import { DELIVERY_LABEL, T } from "./texts.js";
import { getConversation, norm, setConversation, setHuman, type ConvState } from "./conversation.js";
import { enqueue, sendText } from "../outbox.js";
import { getStore, isStoreActive, type StoreRow } from "../platform/platform.js";
import { availableQty, maxPerOrder, catalogForAi, getProduct, listCategoriesWithCounts, listProducts, stockLabel, type ProductRow } from "../store/catalog.js";
import { claimPaid, createOrder, orderCode, quote } from "../store/orders.js";
import { brl, fmtDateTime, onlyDigits, startOfDaySP } from "../lib/format.js";
import { logEvent } from "../activity.js";
import { deliverNotices } from "./notices.js";
import { createLoginLink } from "../web/auth.js";

const HUMAN_HOURS = 12;
const STATUS_LABEL: Record<string, string> = {
  pendente: "⏳ aguardando Pix", entregue: "✅ entregue", sem_estoque: "⚠️ entregue em parte", expirado: "⌛ expirado", cancelado: "❌ cancelado",
};

/** Mensagem recebida no número de uma loja (cliente final ou o próprio lojista). */
export async function handleStorefront(ctx: AppCtx, msg: InboundMessage): Promise<unknown> {
  const now = ctx.clock.now();
  const store = await getStore(ctx.db, msg.session);
  if (!store) return;
  const S = store.id;
  const phone = msg.phone || onlyDigits(msg.jid.split("@")[0]);
  // registra o cliente: a partir daqui o bot pode responder (ele falou primeiro)
  await ctx.db.query(
    `INSERT INTO customers (store_id, jid, phone, name, first_inbound_at, last_inbound_at, created_at) VALUES ($1,$2,$3,$4,$5,$5,$5)
     ON CONFLICT (store_id, jid) DO UPDATE SET last_inbound_at = EXCLUDED.last_inbound_at, name = COALESCE(EXCLUDED.name, customers.name),
       phone = COALESCE(customers.phone, EXCLUDED.phone), first_inbound_at = COALESCE(customers.first_inbound_at, EXCLUDED.first_inbound_at)`,
    [S, msg.jid, phone, msg.pushName, now]);
  const reply = (text: string) => sendText(ctx, ctx.db, S, msg.jid, text);
  const conv = await getConversation(ctx.db, S, msg.jid);
  const st: ConvState = conv?.state ?? {};
  const setState = (s: ConvState) => setConversation(ctx.db, S, msg.jid, s, now);
  const raw = msg.text.trim();
  const t = norm(raw);
  const words = t.split(/\s+/);

  // Atendimento humano: o bot fica em silêncio nessa conversa
  if (conv?.human_until && new Date(conv.human_until) > now) {
    if (t === "menu") { await setHuman(ctx.db, S, msg.jid, null, now); }
    else return;
  }

  const isOwner = phone === store.owner_phone;
  if (isOwner && (t === "admin" || t === "painel admin")) return ownerStoreAdmin(ctx, store, reply);

  if (!isStoreActive(store, now)) {
    const last = st.closedAt ? new Date(st.closedAt).getTime() : 0;
    if (now.getTime() - last > 6 * 3600_000) { await setState({ ...st, closedAt: now.toISOString() }); await reply(T.storeClosed(store.name)); }
    return;
  }
  const cust = await ctx.db.one<{ blocked: boolean; balance_cents: number }>("SELECT blocked, balance_cents FROM customers WHERE store_id = $1 AND jid = $2", [S, msg.jid]);
  if (cust?.blocked) return;
  await deliverNotices(ctx, S, msg.jid, ["clientes"]);

  const welcome = async () => {
    await setState({ step: "menu" });
    const text = T.storeWelcome({ name: store.name, welcome: store.welcome, footer: store.footer });
    const banner = await ctx.db.one<{ has: boolean }>("SELECT banner IS NOT NULL AS has FROM stores WHERE id = $1", [S]);
    if (banner?.has) return enqueue(ctx, ctx.db, { session: S, jid: msg.jid, kind: "image", payload: { caption: text, bannerOfStore: S } });
    return reply(text);
  };
  const showCatalog = async () => {
    const cats = await listCategoriesWithCounts(ctx.db, S);
    const loose = await listProducts(ctx.db, S, { onlyActive: true, categoryId: null });
    if (!cats.length) return showProducts(null, "Catálogo");
    const list = [...cats, ...(loose.length ? [{ id: null, name: "Outros", n: loose.length }] : [])];
    await setState({ step: "cats", cats: list.map((c) => c.id) });
    return reply(T.categories(list));
  };
  const showProducts = async (categoryId: number | null | undefined, title: string, search?: string) => {
    const ps = search ? await listProducts(ctx.db, S, { onlyActive: true, search }) : await listProducts(ctx.db, S, { onlyActive: true, categoryId: categoryId === undefined ? undefined : categoryId });
    const all = categoryId === null && !search ? ps : ps;
    if (!all.length) { await setState({ step: "menu" }); return reply(search ? T.searchNone : T.noProducts); }
    await setState({ step: "prods", prods: all.slice(0, 30).map((p) => p.id), title, categoryId: categoryId ?? null });
    return reply(T.products(title, all.slice(0, 30).map((p) => ({ name: p.name, price_cents: p.price_cents, stockLabel: stockLabel(p) }))));
  };
  const showProduct = async (p: ProductRow) => {
    await setState({ ...st, step: "product", pid: p.id });
    const text = T.product({ name: p.name, description: p.description, price_cents: p.price_cents, stockLabel: stockLabel(p), typeLabel: DELIVERY_LABEL[p.type] });
    if (p.has_photo) return enqueue(ctx, ctx.db, { session: S, jid: msg.jid, kind: "image", payload: { caption: text, photoOfProduct: p.id } });
    return reply(text);
  };
  const showOrders = async () => {
    const os = await ctx.db.query<{ id: string; product_name: string; qty: number; total_cents: number; status: string; created_at: Date }>(
      "SELECT id, product_name, qty, total_cents, status, created_at FROM orders WHERE store_id = $1 AND customer_jid = $2 ORDER BY created_at DESC LIMIT 8", [S, msg.jid]);
    await setState({ step: "menu" });
    return reply(T.myOrders(os.map((o) => `🧾 ${orderCode(o.id)} · ${fmtDateTime(new Date(o.created_at))}\n${o.qty}x ${o.product_name} · ${brl(o.total_cents)} · ${STATUS_LABEL[o.status] ?? o.status}`)));
  };
  const callHuman = async () => {
    await setHuman(ctx.db, S, msg.jid, new Date(now.getTime() + HUMAN_HOURS * 3600_000), now);
    await logEvent(ctx.db, now, S, "atendimento_humano", { jid: msg.jid });
    const owner = await ctx.db.one<{ jid: string }>("SELECT jid FROM platform_users WHERE phone = $1", [store.owner_phone]);
    if (owner) await sendText(ctx, ctx.db, CENTRAL, owner.jid, T.humanRequestedAlert(store.name, `${msg.pushName ?? ""} +${phone}`.trim()));
    return reply(T.humanOn);
  };
  const clientPanel = async () => {
    const r = (await ctx.db.one<{ n: number; v: number }>("SELECT COUNT(*)::int AS n, COALESCE(SUM(total_cents),0)::int AS v FROM orders WHERE store_id = $1 AND customer_jid = $2 AND status IN ('entregue','sem_estoque')", [S, msg.jid]))!;
    await setState({ step: "menu" });
    return reply(T.clientPanel({ balance: cust?.balance_cents ?? 0, orders: r.n, spent: r.v }));
  };

  // ── comandos globais ──
  if (["oi", "ola", "menu", "inicio", "start", "comecar", "bom dia", "boa tarde", "boa noite"].includes(t)) return welcome();
  if (["catalogo", "produtos", "loja"].includes(t)) return showCatalog();
  if (words[0] === "buscar") { if (words.length > 1) return showProducts(undefined, `Busca: ${raw.split(/\s+/).slice(1).join(" ")}`, raw.split(/\s+/).slice(1).join(" ")); await setState({ step: "search" }); return reply(T.searchAsk); }
  if (["pedidos", "meus pedidos"].includes(t)) return showOrders();
  if (["saldo", "meu saldo"].includes(t)) { await setState({ step: "menu" }); return reply(T.myBalance(cust?.balance_cents ?? 0)); }
  if (t === "painel") return clientPanel();
  if (["atendente", "humano", "falar com atendente"].includes(t)) return callHuman();
  if (t === "suporte") return reply(store.support_text ? `💬 ${store.support_text}\n\nOu digite *atendente*.` : "💬 Digite *atendente* para falar com o lojista.");
  if (t === "cancelar") { await setState({ step: "menu" }); return reply(T.orderCancelled + "\n\nDigite *menu* para recomeçar."); }
  if (["como funciona", "ajuda"].includes(t)) { await setState({ step: "how" }); return reply(T.storeHow); }

  const step = st.step ?? "new";
  const n = /^\d{1,3}$/.test(t) ? Number(t) : null;

  switch (step) {
    case "new": return welcome();
    case "menu":
    case "how": {
      switch (n) {
        case 1: return showCatalog();
        case 2: await setState({ step: "search" }); return reply(T.searchAsk);
        case 3: return showOrders();
        case 4: await setState({ step: "menu" }); return reply(T.myBalance(cust?.balance_cents ?? 0));
        case 5: return callHuman();
        case 6: await setState({ step: "how" }); return reply(T.storeHow);
        case 0: return welcome();
      }
      return maybeAi(ctx, store, msg.jid, raw, welcome);
    }
    case "search": return raw ? showProducts(undefined, `Busca: ${raw}`, raw) : reply(T.searchAsk);
    case "cats": {
      if (n === 0) return welcome();
      const ids: (number | null)[] = st.cats ?? [];
      if (n && n >= 1 && n <= ids.length) {
        const id = ids[n - 1];
        const name = id === null ? "Outros" : (await ctx.db.one<{ name: string }>("SELECT name FROM categories WHERE id = $1", [id]))?.name ?? "Catálogo";
        return showProducts(id, name);
      }
      return showCatalog();
    }
    case "prods": {
      if (n === 0) return showCatalog();
      const ids: number[] = st.prods ?? [];
      if (n && n >= 1 && n <= ids.length) {
        const p = await getProduct(ctx.db, S, ids[n - 1]);
        if (p && p.active) return showProduct(p);
      }
      return reply(T.unknown);
    }
    case "product": {
      if (n === 0) return st.prods ? showProducts(st.categoryId ?? undefined, st.title ?? "Catálogo") : showCatalog();
      if (n === 1) {
        const p = await getProduct(ctx.db, S, st.pid);
        if (!p || !p.active || availableQty(p) <= 0) { await setState({ step: "menu" }); return reply(T.outOfStock); }
        const max = maxPerOrder(p);
        if (max === 1) { await setState({ ...st, step: "coupon", qty: 1 }); return reply(T.askCoupon); }
        await setState({ ...st, step: "qty", max });
        return reply(T.askQty(max));
      }
      return reply(T.unknown);
    }
    case "qty": {
      const max = st.max ?? 1;
      if (!n || n < 1 || n > max) return reply(T.badQty(max));
      await setState({ ...st, step: "coupon", qty: n });
      return reply(T.askCoupon);
    }
    case "coupon": {
      const code = t === "0" || t === "nao" || t === "pular" ? null : raw.toUpperCase();
      const q = await quote(ctx, ctx.db, { storeId: S, customerJid: msg.jid, productId: st.pid, qty: st.qty, coupon: code });
      if (!q.ok) {
        if (q.reason === "cupom_invalido") return reply(T.couponBad);
        await setState({ step: "menu" });
        return reply(q.reason === "sem_estoque" || q.reason === "quantidade_invalida" ? T.outOfStock : T.storeClosed(store.name));
      }
      await setState({ ...st, step: "summary", coupon: q.coupon });
      return reply(T.summary({ product: q.product.name, qty: q.qty, subtotal: q.subtotal, discount: q.discount, total: q.total, balance: cust?.balance_cents ?? 0 }));
    }
    case "summary": {
      if (n === 0) { await setState({ step: "menu" }); return reply(T.orderCancelled); }
      if (n !== 1 && n !== 2) return reply(T.unknown);
      const r = await createOrder(ctx, { storeId: S, customerJid: msg.jid, productId: st.pid, qty: st.qty, coupon: st.coupon, useBalance: n === 2 });
      if (!r.ok) {
        await setState({ step: "menu" });
        if (r.reason === "sem_pagamento" || r.reason === "erro_pix") return reply(T.noPayment);
        if (r.reason === "saldo_insuficiente") return reply("💰 Saldo insuficiente. Digite *1* no catálogo e pague com Pix.");
        if (r.reason === "sem_estoque" || r.reason === "quantidade_invalida") return reply(T.outOfStock);
        return reply(T.storeClosed(store.name));
      }
      if (r.kind === "saldo") return reply(T.paidBalance);
      if (r.kind === "pix_mp") {
        await setState({ step: "menu", lastOrder: r.order.id });
        await enqueue(ctx, ctx.db, { session: S, jid: msg.jid, kind: "image", payload: { dataB64: r.qrBase64, mime: "image/png", caption: T.pixMp(r.order.total_cents) } });
        return reply(r.copia);
      }
      await setState({ step: "pix_chave", orderId: r.order.id });
      await reply(T.pixKey(r.order.total_cents, orderCode(r.order.id)));
      await reply(r.copia);
      return reply("*1* ✅ Já paguei\n*0* ❌ Cancelar pedido");
    }
    case "pix_chave": {
      if (n === 1 || msg.hasMedia) {
        await claimPaid(ctx, st.orderId);
        await setState({ step: "menu" });
        return reply(T.claimedPaid);
      }
      if (n === 0) {
        await ctx.db.query("UPDATE orders SET status = 'cancelado' WHERE id = $1 AND status = 'pendente'", [st.orderId]);
        await setState({ step: "menu" });
        return reply(T.orderCancelled);
      }
      return reply("*1* ✅ Já paguei\n*0* ❌ Cancelar pedido");
    }
    case "review": {
      if (t === "pular") { await setState({ step: "menu" }); return welcome(); }
      if (n && n >= 1 && n <= 5) {
        await ctx.db.query(
          "INSERT INTO store_reviews (store_id, order_id, customer_jid, stars, created_at) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (order_id) DO UPDATE SET stars = EXCLUDED.stars",
          [S, st.orderId, msg.jid, n, now]);
        await setState({ step: "review_comment", orderId: st.orderId });
        return reply(`${"⭐".repeat(n)} Obrigado! Quer deixar um comentário? Escreva aqui (ou *pular*).`);
      }
      return welcome();
    }
    case "review_comment": {
      if (t !== "pular") await ctx.db.query("UPDATE store_reviews SET comment = $2 WHERE order_id = $1", [st.orderId, raw.slice(0, 500)]);
      await setState({ step: "menu" });
      return reply(T.reviewThanks);
    }
    default:
      return welcome();
  }
}

/** IA opcional (desligada por padrão): responde dúvidas sobre o catálogo, com cota diária. */
async function maybeAi(ctx: AppCtx, store: StoreRow, jid: string, question: string, fallback: () => Promise<unknown>) {
  if (!store.ai_enabled || !ctx.ai.enabled || question.length < 6) return fallback();
  const now = ctx.clock.now();
  const used = (await ctx.db.one<{ n: number }>("SELECT COUNT(*)::int AS n FROM events WHERE kind = 'ia_resposta' AND created_at >= $1", [startOfDaySP(now)]))!.n;
  if (used >= ctx.config.aiDailyQuota) return fallback();
  try {
    const a = await ctx.ai.answer({ storeName: store.name, catalog: await catalogForAi(ctx.db, store.id), question });
    if (!a) return fallback();
    await logEvent(ctx.db, now, store.id, "ia_resposta", {});
    return sendText(ctx, ctx.db, store.id, jid, `${a}\n\n_Digite *menu* para ver as opções._`);
  } catch { return fallback(); }
}

/** "admin" mandado pelo próprio lojista no número da loja: resumo + link da Central. */
async function ownerStoreAdmin(ctx: AppCtx, store: StoreRow, reply: (t: string) => Promise<unknown>) {
  const now = ctx.clock.now();
  const day = startOfDaySP(now);
  const q = async (sql: string, p: unknown[]) => (await ctx.db.one<any>(sql, p))!;
  const [today, total, pend] = await Promise.all([
    q("SELECT COUNT(*)::int AS n, COALESCE(SUM(total_cents),0)::int AS v FROM orders WHERE store_id = $1 AND status IN ('entregue','sem_estoque') AND delivered_at >= $2", [store.id, day]),
    q("SELECT COUNT(*)::int AS n, COALESCE(SUM(total_cents),0)::int AS v FROM orders WHERE store_id = $1 AND status IN ('entregue','sem_estoque')", [store.id]),
    q("SELECT COUNT(*)::int AS n FROM orders WHERE store_id = $1 AND status = 'pendente' AND expires_at > $2", [store.id, now]),
  ]);
  return reply([
    `👑 *${store.name} · Painel*`,
    `📅 Hoje: ${today.n} venda(s) · ${brl(today.v)}`,
    `📈 Total: ${total.n} venda(s) · ${brl(total.v)}`,
    `⏳ Pix aguardando: ${pend.n}`,
    `💠 Mercado Pago: ${store.mp_token_enc ? "✅" : "⚠️ não configurado"} · 🔑 Chave: ${store.pix_key ? "✅" : "—"}`,
    "",
    `🖥 ${BRAND.storeHubName} (vale 20 min, não compartilhe):`,
    await createLoginLink(ctx, store.id),
  ].join("\n"));
}
