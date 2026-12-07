import { BRAND } from "../brand.js";
import { randomUUID } from "node:crypto";
import type { AppCtx } from "../ctx.js";
import { CENTRAL } from "../ctx.js";
import type { Db } from "../db/db.js";
import { DAY_MS, MIN_MS, onlyDigits } from "../lib/format.js";
import { enqueue, sendText } from "../outbox.js";
import { T, TYPE_LABEL } from "../bot/texts.js";
import { logActivity, logEvent } from "../activity.js";
import { getStore, isStoreActive, type StoreRow } from "../platform/platform.js";
import { maxPerOrder, getProduct, type ProductRow } from "./catalog.js";
import { buildPixCopiaECola } from "../payments/pix-static.js";
import { setConversation } from "../bot/conversation.js";

export interface OrderRow {
  id: string; store_id: string; customer_jid: string; product_id: number; product_name: string; qty: number; unit_cents: number;
  discount_cents: number; total_cents: number; coupon: string | null; pay_method: string; pay_id: string | null; status: string;
  copia_cola: string | null; created_at: Date; expires_at: Date; paid_at: Date | null; delivered_at: Date | null; reminded: boolean;
  claimed_paid_at: Date | null; balance_used_cents: number;
}

export const orderCode = (id: string) => id.replace(/-/g, "").slice(0, 8).toUpperCase();

export type QuoteError = "loja_fechada" | "produto_indisponivel" | "sem_estoque" | "quantidade_invalida" | "cupom_invalido" | "cliente_bloqueado";
export type Quote = { ok: true; product: ProductRow; store: StoreRow; qty: number; subtotal: number; discount: number; total: number; coupon: string | null } | { ok: false; reason: QuoteError };

export async function quote(ctx: AppCtx, db: Db, input: { storeId: string; customerJid: string; productId: number; qty: number; coupon?: string | null }): Promise<Quote> {
  const now = ctx.clock.now();
  const store = await getStore(db, input.storeId);
  if (!store || !isStoreActive(store, now)) return { ok: false, reason: "loja_fechada" };
  const cust = await db.one<{ blocked: boolean }>("SELECT blocked FROM customers WHERE store_id = $1 AND jid = $2", [input.storeId, input.customerJid]);
  if (cust?.blocked) return { ok: false, reason: "cliente_bloqueado" };
  const product = await getProduct(db, input.storeId, input.productId);
  if (!product || !product.active) return { ok: false, reason: "produto_indisponivel" };
  const qty = Math.floor(input.qty);
  const max = maxPerOrder(product);
  if (max <= 0) return { ok: false, reason: "sem_estoque" };
  if (!(qty >= 1 && qty <= max)) return { ok: false, reason: "quantidade_invalida" };
  const subtotal = product.price_cents * qty;
  let discount = 0;
  let coupon: string | null = null;
  if (input.coupon) {
    const code = input.coupon.trim().toUpperCase();
    const c = await db.one<{ pct: number; max_uses: number | null; uses: number; active: boolean; expires_at: Date | null }>(
      "SELECT * FROM coupons WHERE store_id = $1 AND code = $2", [input.storeId, code]);
    if (!c || !c.active || (c.max_uses != null && c.max_uses > 0 && c.uses >= c.max_uses) || (c.expires_at && new Date(c.expires_at) <= now))
      return { ok: false, reason: "cupom_invalido" };
    discount = Math.round(subtotal * c.pct / 100);
    coupon = code;
  }
  return { ok: true, product, store, qty, subtotal, discount, total: Math.max(0, subtotal - discount), coupon };
}

export type CreateResult =
  | { ok: true; kind: "pix_mp"; order: OrderRow; qrBase64: string; copia: string }
  | { ok: true; kind: "pix_chave"; order: OrderRow; copia: string }
  | { ok: true; kind: "saldo"; order: OrderRow }
  | { ok: false; reason: QuoteError | "sem_pagamento" | "saldo_insuficiente" | "erro_pix" };

/** Cria o pedido e gera o pagamento. */
export async function createOrder(ctx: AppCtx, input: { storeId: string; customerJid: string; productId: number; qty: number; coupon?: string | null; useBalance?: boolean }): Promise<CreateResult> {
  const now = ctx.clock.now();
  const q = await quote(ctx, ctx.db, input);
  if (!q.ok) return q;
  const id = randomUUID();
  const base = [id, q.store.id, input.customerJid, q.product.id, q.product.name, q.qty, q.product.price_cents, q.discount, q.total, q.coupon];

  // Pagamento com saldo (ou pedido grátis com cupom de 100%)
  if (input.useBalance || q.total === 0) {
    const r = await ctx.db.tx(async (db) => {
      if (q.total > 0) {
        const ok = await db.one("UPDATE customers SET balance_cents = balance_cents - $3 WHERE store_id = $1 AND jid = $2 AND balance_cents >= $3 RETURNING jid",
          [q.store.id, input.customerJid, q.total]);
        if (!ok) return null;
      }
      return (await db.query<OrderRow>(
        `INSERT INTO orders (id, store_id, customer_jid, product_id, product_name, qty, unit_cents, discount_cents, total_cents, coupon, pay_method, status, balance_used_cents, created_at, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'saldo','pendente',$9,$11,$11) RETURNING *`, [...base, now]))[0];
    });
    if (!r) return { ok: false, reason: "saldo_insuficiente" };
    await fulfillOrder(ctx, r.id, "saldo");
    return { ok: true, kind: "saldo", order: (await getOrder(ctx.db, r.id))! };
  }

  const mpToken = q.store.mp_token_enc ? ctx.crypto.decrypt(q.store.mp_token_enc) : null;
  const hasKey = !!q.store.pix_key;
  const useMp = !!mpToken && q.store.pix_mode !== "chave";
  if (!useMp && !hasKey) return { ok: false, reason: "sem_pagamento" };

  if (useMp) {
    const expires = new Date(now.getTime() + ctx.config.pixMinutes * MIN_MS);
    const order = (await ctx.db.query<OrderRow>(
      `INSERT INTO orders (id, store_id, customer_jid, product_id, product_name, qty, unit_cents, discount_cents, total_cents, coupon, pay_method, status, created_at, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'pix_mp','pendente',$11,$12) RETURNING *`, [...base, now, expires]))[0];
    try {
      const pix = await ctx.mp.createPix(mpToken!, {
        amountCents: q.total,
        description: `${q.store.name} · ${q.qty}x ${q.product.name}`,
        externalReference: "pedido:" + id,
        notificationUrl: `${ctx.config.publicUrl}/webhooks/mp/loja/${q.store.id}/${q.store.hook_key}`,
        expiresAt: expires,
        payerEmail: `cliente${onlyDigits(input.customerJid).slice(-11) || "x"}@${BRAND.emailDomain}`,
        idempotencyKey: id,
      });
      const o = (await ctx.db.query<OrderRow>("UPDATE orders SET pay_id = $2, copia_cola = $3 WHERE id = $1 RETURNING *", [id, pix.id, pix.qrCode]))[0];
      return { ok: true, kind: "pix_mp", order: o, qrBase64: pix.qrBase64, copia: pix.qrCode };
    } catch (e) {
      ctx.log.warn({ err: String(e), store: q.store.id }, "falha ao gerar Pix no Mercado Pago");
      if (!hasKey) {
        await ctx.db.query("UPDATE orders SET status = 'cancelado' WHERE id = $1", [id]);
        return { ok: false, reason: "erro_pix" };
      }
      // modo auto: chave só se o MP falhar
      await ctx.db.query("UPDATE orders SET pay_method = 'pix_chave', expires_at = $2 WHERE id = $1", [id, new Date(now.getTime() + DAY_MS)]);
      return keyPix(ctx, id, q.store, q.total);
    }
  }

  await ctx.db.query(
    `INSERT INTO orders (id, store_id, customer_jid, product_id, product_name, qty, unit_cents, discount_cents, total_cents, coupon, pay_method, status, created_at, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'pix_chave','pendente',$11,$12)`, [...base, now, new Date(now.getTime() + DAY_MS)]);
  return keyPix(ctx, id, q.store, q.total);
}

async function keyPix(ctx: AppCtx, id: string, store: StoreRow, total: number): Promise<CreateResult> {
  const copia = buildPixCopiaECola({ key: store.pix_key!, name: store.pix_name || store.name, city: store.pix_city || "BRASIL", amountCents: total, txid: orderCode(id) });
  const o = (await ctx.db.query<OrderRow>("UPDATE orders SET copia_cola = $2 WHERE id = $1 RETURNING *", [id, copia]))[0];
  return { ok: true, kind: "pix_chave", order: o, copia };
}

export const getOrder = (db: Db, id: string) => db.one<OrderRow>("SELECT * FROM orders WHERE id = $1", [id]);

export type PayConfirm = "confirmado" | "ja_processado" | "nao_aprovado" | "desconhecido" | "valor_incorreto" | "sem_token";

/** Webhook/consulta: confere no Mercado Pago (status + valor + referência) e entrega. Idempotente. */
export async function confirmStorePayment(ctx: AppCtx, storeId: string, payId: string): Promise<PayConfirm> {
  const order = await ctx.db.one<OrderRow>("SELECT * FROM orders WHERE pay_id = $1 AND store_id = $2", [payId, storeId]);
  if (!order) return "desconhecido";
  if (order.status !== "pendente" && order.status !== "expirado") return "ja_processado";
  const store = await getStore(ctx.db, storeId);
  if (!store?.mp_token_enc) return "sem_token";
  const p = await ctx.mp.getPayment(ctx.crypto.decrypt(store.mp_token_enc), payId);
  if (p.status !== "approved") return "nao_aprovado";
  if (p.externalReference !== "pedido:" + order.id || p.transactionAmountCents < order.total_cents) {
    await logActivity(ctx.db, ctx.clock.now(), storeId, "sistema", `⚠️ Pagamento ${payId} aprovado com valor/referência divergente — bloqueado`);
    return "valor_incorreto";
  }
  const r = await fulfillOrder(ctx, order.id, "pix_mp");
  return r === "entregue" || r === "parcial" ? "confirmado" : "ja_processado";
}

/** Pix por chave: o lojista confere no banco e aprova. */
export async function approveManualOrder(ctx: AppCtx, storeId: string, codeOrId: string, actor: string): Promise<"aprovado" | "nao_encontrado" | "ja_processado"> {
  const code = codeOrId.trim().toUpperCase();
  const rows = await ctx.db.query<OrderRow>(
    "SELECT * FROM orders WHERE store_id = $1 AND pay_method = 'pix_chave' AND (id = $2 OR upper(substr(replace(id::text,'-',''),1,8)) = $3) ORDER BY created_at DESC LIMIT 1",
    [storeId, codeOrId.trim(), code]);
  const o = rows[0];
  if (!o) return "nao_encontrado";
  if (o.status !== "pendente" && o.status !== "expirado") return "ja_processado";
  const r = await fulfillOrder(ctx, o.id, "pix_chave");
  if (r === "ja_entregue") return "ja_processado";
  await logActivity(ctx.db, ctx.clock.now(), storeId, actor, `Aprovou Pix na chave do pedido ${orderCode(o.id)}`);
  return "aprovado";
}

export type FulfillResult = "entregue" | "parcial" | "ja_entregue" | "nao_encontrado";

/**
 * Entrega o pedido. Garantias:
 *  - a linha em `deliveries` (chave primária = pedido) só entra uma vez → nunca entrega duas vezes;
 *  - itens de estoque são reservados com FOR UPDATE SKIP LOCKED e marcados com o pedido → um item nunca vai para dois clientes;
 *  - as mensagens vão para a fila com dedupe_key por pedido.
 */
export async function fulfillOrder(ctx: AppCtx, orderId: string, via: string): Promise<FulfillResult> {
  const now = ctx.clock.now();
  return ctx.db.tx(async (db) => {
    const claim = await db.one("INSERT INTO deliveries (order_id, store_id, created_at) SELECT id, store_id, $2 FROM orders WHERE id = $1 ON CONFLICT (order_id) DO NOTHING RETURNING order_id", [orderId, now]);
    if (!claim) {
      const exists = await db.one("SELECT 1 FROM orders WHERE id = $1", [orderId]);
      return exists ? "ja_entregue" : "nao_encontrado";
    }
    const o = (await db.query<OrderRow>("SELECT * FROM orders WHERE id = $1 FOR UPDATE", [orderId]))[0];
    const store = (await getStore(db, o.store_id))!;
    const p = await db.one<ProductRow & { fixed_content_enc: string | null }>(
      "SELECT id, name, type, fixed_content_enc, file_name, file_mime, group_jid, access_days, (file_data IS NOT NULL) AS has_file FROM products WHERE id = $1", [o.product_id]);
    const S = o.store_id;
    const J = o.customer_jid;
    const msgs: { kind: "text" | "document"; payload: Record<string, unknown> }[] = [];
    let delivered = o.qty;

    if (p?.type === "estoque") {
      const items = await db.query<{ id: number; content_enc: string }>(
        `UPDATE stock_items SET order_id = $1, sold_at = $2 WHERE id IN (
           SELECT id FROM stock_items WHERE product_id = $3 AND order_id IS NULL ORDER BY id LIMIT $4 FOR UPDATE SKIP LOCKED
         ) RETURNING id, content_enc`, [orderId, now, o.product_id, o.qty]);
      items.sort((a, b) => a.id - b.id);
      delivered = items.length;
      items.forEach((it, i) => msgs.push({ kind: "text", payload: { text: T.deliveryItem(i + 1, items.length, ctx.crypto.decrypt(it.content_enc)) } }));
    } else if (p && (p.type === "link" || p.type === "texto") && p.fixed_content_enc) {
      msgs.push({ kind: "text", payload: { text: ctx.crypto.decrypt(p.fixed_content_enc) } });
    } else if (p?.type === "arquivo" && p.has_file) {
      // o arquivo é lido do banco pelo worker na hora do envio (não duplica o binário na fila)
      msgs.push({ kind: "document", payload: { productId: p.id, fileName: p.file_name, mime: p.file_mime, caption: p.name } });
    } else if (p?.type === "grupo" && p.group_jid) {
      const exp = p.access_days ? new Date(now.getTime() + p.access_days * DAY_MS) : null;
      const ga = (await db.query<{ id: number }>(
        "INSERT INTO group_access (store_id, order_id, group_jid, customer_jid, method, expires_at, created_at) VALUES ($1,$2,$3,$4,'pendente',$5,$6) RETURNING id",
        [S, orderId, p.group_jid, J, exp, now]))[0];
      // para adicionar no grupo usa o número (jid @s.whatsapp.net) quando conhecido
      const c = await db.one<{ phone: string | null }>("SELECT phone FROM customers WHERE store_id = $1 AND jid = $2", [S, J]);
      const participant = c?.phone ? `${c.phone}@s.whatsapp.net` : J;
      await enqueue(ctx, db, { session: S, jid: p.group_jid, kind: "group_add", payload: { participant, ref: String(ga.id) }, dedupeKey: `grupo-add:${orderId}` });
    } else {
      delivered = 0;
    }

    const missing = o.qty - delivered;
    const status = missing > 0 ? "sem_estoque" : "entregue";
    await db.query("UPDATE orders SET status = $2, paid_at = COALESCE(paid_at, $3), delivered_at = $3 WHERE id = $1", [orderId, status, now]);
    if (o.coupon) await db.query("UPDATE coupons SET uses = uses + 1 WHERE store_id = $1 AND code = $2", [S, o.coupon]);

    await enqueue(ctx, db, { session: S, jid: J, kind: "text", payload: { text: T.deliveredHeader(o.product_name, o.qty) }, dedupeKey: `entrega:${orderId}:h` });
    for (let i = 0; i < msgs.length; i++) {
      await enqueue(ctx, db, { session: S, jid: J, kind: msgs[i].kind, payload: msgs[i].payload as any, dedupeKey: `entrega:${orderId}:${i}` });
    }
    let credit = 0;
    if (missing > 0) {
      credit = Math.round(o.total_cents * missing / o.qty);
      if (credit > 0) {
        await db.query("UPDATE customers SET balance_cents = balance_cents + $3 WHERE store_id = $1 AND jid = $2", [S, J, credit]);
        await enqueue(ctx, db, { session: S, jid: J, kind: "text", payload: { text: T.partialStock(credit) }, dedupeKey: `entrega:${orderId}:credito` });
      }
    }
    // cashback em saldo (só sobre o que foi pago em dinheiro e entregue)
    if (store.cashback_pct > 0 && o.pay_method !== "saldo") {
      const cb = Math.floor((o.total_cents - credit) * store.cashback_pct / 100);
      if (cb > 0) {
        await db.query("UPDATE customers SET balance_cents = balance_cents + $3 WHERE store_id = $1 AND jid = $2", [S, J, cb]);
        await enqueue(ctx, db, { session: S, jid: J, kind: "text", payload: { text: T.cashback(cb) }, dedupeKey: `entrega:${orderId}:cashback` });
      }
    }
    await enqueue(ctx, db, { session: S, jid: J, kind: "text", payload: { text: T.reviewAsk }, dedupeKey: `entrega:${orderId}:avaliar` });
    await setConversation(db, S, J, { step: "review", orderId }, now);

    await logEvent(db, now, S, "venda", { orderId, total: o.total_cents, via, qty: o.qty, delivered });
    // aviso de venda no WhatsApp do lojista (pelo número central)
    const owner = await db.one<{ jid: string }>("SELECT jid FROM platform_users WHERE phone = $1", [store.owner_phone]);
    if (owner) {
      await sendText(ctx, db, CENTRAL, owner.jid, T.saleAlert({
        store: store.name, product: o.product_name, qty: o.qty, total: o.total_cents, customer: "+" + onlyDigits(J.split("@")[0]),
        method: o.pay_method === "saldo" ? "saldo" : o.pay_method === "pix_chave" ? "Pix na chave" : "Pix automático",
      }), `aviso-venda:${orderId}`);
      if (missing > 0) await sendText(ctx, db, CENTRAL, owner.jid, T.noStockAlert(store.name, o.product_name), `aviso-estoque:${orderId}`);
    }
    return missing > 0 ? "parcial" : "entregue";
  });
}

/** Pix por chave: cliente avisou que pagou → avisa o lojista (uma vez). */
export async function claimPaid(ctx: AppCtx, orderId: string) {
  const now = ctx.clock.now();
  const o = await ctx.db.one<OrderRow>("UPDATE orders SET claimed_paid_at = $2 WHERE id = $1 AND pay_method = 'pix_chave' AND status = 'pendente' AND claimed_paid_at IS NULL RETURNING *", [orderId, now]);
  if (!o) return false;
  const store = (await getStore(ctx.db, o.store_id))!;
  const owner = await ctx.db.one<{ jid: string }>("SELECT jid FROM platform_users WHERE phone = $1", [store.owner_phone]);
  if (owner) await sendText(ctx, ctx.db, CENTRAL, owner.jid, T.manualPixAlert({ store: store.name, code: orderCode(o.id), product: o.product_name, total: o.total_cents, customer: "+" + onlyDigits(o.customer_jid.split("@")[0]) }), `aviso-chave:${o.id}`);
  return true;
}

/**
 * Rotina de pedidos pendentes:
 *  - consulta o Mercado Pago (caso o webhook não tenha chegado) e entrega se aprovado;
 *  - expira Pix vencido;
 *  - recuperação de carrinho: 1 lembrete só, para quem gerou o Pix e ainda não pagou.
 */
export async function runPendingOrders(ctx: AppCtx) {
  const now = ctx.clock.now();
  const pend = await ctx.db.query<OrderRow>(
    "SELECT * FROM orders WHERE status = 'pendente' AND pay_method = 'pix_mp' AND pay_id IS NOT NULL AND created_at <= $1 ORDER BY created_at LIMIT 100",
    [new Date(now.getTime() - MIN_MS)]);
  for (const o of pend) {
    try {
      const r = await confirmStorePayment(ctx, o.store_id, o.pay_id!);
      if (r === "confirmado") continue;
    } catch (e) { ctx.log.warn({ err: String(e), order: o.id }, "consulta de pagamento falhou"); }
    if (new Date(o.expires_at) <= now) {
      await ctx.db.query("UPDATE orders SET status = 'expirado' WHERE id = $1 AND status = 'pendente'", [o.id]);
    }
  }
  await ctx.db.query("UPDATE orders SET status = 'expirado' WHERE status = 'pendente' AND pay_method = 'pix_chave' AND expires_at <= $1 AND claimed_paid_at IS NULL", [now]);

  // recuperação de carrinho (1 lembrete, Pix com pelo menos 10 min e ainda válido por 5+ min)
  const remind = await ctx.db.query<OrderRow>(
    `UPDATE orders SET reminded = true WHERE id IN (
       SELECT id FROM orders WHERE status = 'pendente' AND reminded = false AND pay_method IN ('pix_mp','pix_chave') AND claimed_paid_at IS NULL
         AND created_at <= $1 AND expires_at > $2 LIMIT 100
     ) RETURNING *`, [new Date(now.getTime() - 10 * MIN_MS), new Date(now.getTime() + 5 * MIN_MS)]);
  for (const o of remind) {
    await enqueue(ctx, ctx.db, {
      session: o.store_id, jid: o.customer_jid, kind: "text", dedupeKey: `lembrete:${o.id}`,
      payload: { text: `⏰ Seu pedido de *${o.product_name}* ainda está aguardando o Pix. O código continua valendo por alguns minutos; se já pagou, é só aguardar a entrega.` },
    });
  }
}

export { TYPE_LABEL };
