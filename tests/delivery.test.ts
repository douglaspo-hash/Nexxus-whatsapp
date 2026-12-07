import { afterEach, describe, expect, it } from "vitest";
import { makeCtx, jidOf, outboxFor, seedProduct, seedStore, msg, FakeTransport } from "./helpers.js";
import { createOrder, fulfillOrder, approveManualOrder } from "../src/store/orders.js";
import { handleStorefront } from "../src/bot/storefront.js";
import { processOne } from "../src/wa/sender.js";
import { runGroupExpiry } from "../src/store/groups.js";

let close: (() => Promise<void>) | null = null;
afterEach(async () => { await close?.(); close = null; });
const noSleep = async () => {};

async function paidOrder(t: Awaited<ReturnType<typeof makeCtx>>, storeId: string, pid: number, phone: string, qty = 1) {
  await handleStorefront(t.ctx, msg(storeId, phone, "oi"));
  const r = await createOrder(t.ctx, { storeId, customerJid: jidOf(phone), productId: pid, qty });
  if (!r.ok) throw new Error("pedido falhou: " + r.reason);
  return r.order;
}

describe("entrega sem duplicar", () => {
  it("chamar a entrega várias vezes (inclusive ao mesmo tempo) entrega uma vez", async () => {
    const t = await makeCtx(); close = t.close;
    const { storeId } = await seedStore(t.ctx);
    const pid = await seedProduct(t.ctx, storeId, { stock: ["X1", "X2", "X3"] });
    const o = await paidOrder(t, storeId, pid, "5511933332222");
    const rs = await Promise.all([fulfillOrder(t.ctx, o.id, "teste"), fulfillOrder(t.ctx, o.id, "teste"), fulfillOrder(t.ctx, o.id, "teste")]);
    expect(rs.filter((r) => r === "entregue")).toHaveLength(1);
    expect(rs.filter((r) => r === "ja_entregue")).toHaveLength(2);
    expect(await fulfillOrder(t.ctx, o.id, "teste")).toBe("ja_entregue");
    expect((await t.db.one<any>("SELECT COUNT(*)::int n FROM stock_items WHERE order_id IS NOT NULL")).n).toBe(1);
    expect((await outboxFor(t.db, storeId, jidOf("5511933332222"))).filter((m) => m.payload.text === "X1")).toHaveLength(1);
  });

  it("dois pedidos disputando o mesmo estoque recebem itens diferentes; o que faltou vira saldo", async () => {
    const t = await makeCtx(); close = t.close;
    const { storeId, ownerPhone } = await seedStore(t.ctx);
    const pid = await seedProduct(t.ctx, storeId, { price: 1000, stock: ["K1", "K2", "K3"] });
    const a = await paidOrder(t, storeId, pid, "5511900000001", 2);
    const b = await paidOrder(t, storeId, pid, "5511900000002", 2);   // criado enquanto ainda havia 3
    await Promise.all([fulfillOrder(t.ctx, a.id, "t"), fulfillOrder(t.ctx, b.id, "t")]);
    const items = await t.db.query<any>("SELECT order_id FROM stock_items WHERE order_id IS NOT NULL");
    expect(items).toHaveLength(3);
    const statuses = (await t.db.query<any>("SELECT status FROM orders ORDER BY created_at")).map((r) => r.status).sort();
    expect(statuses).toEqual(["entregue", "sem_estoque"]);
    const credits = await t.db.query<any>("SELECT balance_cents FROM customers WHERE store_id = $1 AND balance_cents > 0", [storeId]);
    expect(credits).toHaveLength(1);
    expect(credits[0].balance_cents).toBe(1000);   // 1 unidade que faltou
    const { CENTRAL } = await import("../src/ctx.js");
    expect((await outboxFor(t.db, CENTRAL, jidOf(ownerPhone))).some((m) => m.payload.text?.includes("sem estoque"))).toBe(true);
  });

  it("aprovação manual repetida não entrega de novo", async () => {
    const t = await makeCtx(); close = t.close;
    const { storeId } = await seedStore(t.ctx, { mpToken: null });
    await t.db.query("UPDATE stores SET pix_key = '+5535999990000' WHERE id = $1", [storeId]);
    const pid = await seedProduct(t.ctx, storeId, { type: "texto", content: "Seu código: 777" });
    const o = await paidOrder(t, storeId, pid, "5511911112222");
    expect(o.pay_method).toBe("pix_chave");
    expect(await approveManualOrder(t.ctx, storeId, o.id, "dono")).toBe("aprovado");
    expect(await approveManualOrder(t.ctx, storeId, o.id, "dono")).toBe("ja_processado");
    expect((await outboxFor(t.db, storeId, jidOf("5511911112222"))).filter((m) => m.payload.text === "Seu código: 777")).toHaveLength(1);
  });

  it("o envio da fila nunca manda a mesma mensagem duas vezes", async () => {
    const t = await makeCtx(); close = t.close;
    const { storeId } = await seedStore(t.ctx);
    const pid = await seedProduct(t.ctx, storeId, { stock: ["Z1"] });
    const o = await paidOrder(t, storeId, pid, "5511922223333");
    await fulfillOrder(t.ctx, o.id, "t");
    const wa = new FakeTransport();
    let n = 0;
    while (await processOne(t.ctx, storeId, wa, noSleep)) n++;
    await Promise.all([processOne(t.ctx, storeId, wa, noSleep), processOne(t.ctx, storeId, wa, noSleep)]);
    expect(wa.sent.filter((s) => s.text === "Z1")).toHaveLength(1);
    expect(n).toBeGreaterThan(2);
  });

  it("acesso a grupo: adiciona; se a privacidade bloquear manda convite; avisa 2 dias antes e remove ao vencer", async () => {
    const t = await makeCtx(); close = t.close;
    const { ctx, db } = t;
    const { storeId } = await seedStore(ctx);
    const G = "120363000000000001@g.us";
    await db.query("INSERT INTO wa_groups (session, jid, subject, is_member, is_admin, updated_at) VALUES ($1,$2,'VIP Sinais',true,true,$3)", [storeId, G, ctx.clock.now()]);
    const pid = await seedProduct(ctx, storeId, { type: "grupo", group: G, days: 30, price: 2990 });
    const wa = new FakeTransport();

    const C1 = "5511900000011";
    const o1 = await paidOrder(t, storeId, pid, C1);
    await fulfillOrder(ctx, o1.id, "t");
    while (await processOne(ctx, storeId, wa, noSleep));
    expect((await db.one<any>("SELECT method FROM group_access WHERE order_id = $1", [o1.id])).method).toBe("adicionado");
    expect(wa.sent.some((s) => s.jid === jidOf(C1) && s.text?.includes("adicionado ao grupo *VIP Sinais*"))).toBe(true);

    wa.addStatus = "403";
    const C2 = "5511900000022";
    const o2 = await paidOrder(t, storeId, pid, C2);
    await fulfillOrder(ctx, o2.id, "t");
    while (await processOne(ctx, storeId, wa, noSleep));
    expect((await db.one<any>("SELECT method FROM group_access WHERE order_id = $1", [o2.id])).method).toBe("convite");
    expect(wa.sent.some((s) => s.jid === jidOf(C2) && s.text?.includes("https://chat.whatsapp.com/CONVITE123"))).toBe(true);

    t.clock.advance(28 * 86_400_000 + 3_600_000);   // faltam < 2 dias
    await runGroupExpiry(ctx);
    await runGroupExpiry(ctx);                          // não repete o aviso
    while (await processOne(ctx, storeId, wa, noSleep));
    expect(wa.sent.filter((s) => s.jid === jidOf(C1) && s.text?.includes("vence em"))).toHaveLength(1);
    expect(wa.removed).toHaveLength(0);

    t.clock.advance(2 * 86_400_000);
    await runGroupExpiry(ctx);
    while (await processOne(ctx, storeId, wa, noSleep));
    expect(wa.removed).toContain(`${G}|${jidOf(C1)}`);
    expect(wa.sent.some((s) => s.jid === jidOf(C1) && s.text?.includes("terminou"))).toBe(true);
  });
});
