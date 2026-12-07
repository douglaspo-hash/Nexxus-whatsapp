import { afterEach, describe, expect, it } from "vitest";
import { makeCtx, msg, jidOf, lastText, outboxFor, seedProduct, seedStore, OWNER } from "./helpers.js";
import { handleStorefront } from "../src/bot/storefront.js";
import { buildServer } from "../src/web/server.js";
import { CENTRAL } from "../src/ctx.js";
import { touchPlatformUser } from "../src/platform/platform.js";

let close: (() => Promise<void>) | null = null;
afterEach(async () => { await close?.(); close = null; });

describe("fluxo de pedido do cliente final", () => {
  it("oi → catálogo → produto → quantidade → cupom → Pix → webhook → entrega automática no privado", async () => {
    const t = await makeCtx();
    close = t.close;
    const { ctx, db, mp } = t;
    const { storeId, hookKey, ownerPhone } = await seedStore(ctx);
    const pid = await seedProduct(ctx, storeId, { name: "Conta Netflix", price: 1500, stock: ["conta1:senha1", "conta2:senha2", "conta3:senha3"] });
    await db.query("INSERT INTO coupons (store_id, code, pct, max_uses) VALUES ($1,'VIP10',10,5)", [storeId]);
    const C = "5511988887777";
    const J = jidOf(C);
    const say = (text: string) => handleStorefront(ctx, msg(storeId, C, text));

    await say("oi");
    expect(await lastText(db, storeId, J)).toContain("*1* 🛒 Catálogo");
    await say("1");
    expect(await lastText(db, storeId, J)).toContain("Conta Netflix · R$ 15,00 · ✅ 3 em estoque");
    await say("1");
    expect(await lastText(db, storeId, J)).toContain("*1* 🛒 Comprar");
    await say("1");
    expect(await lastText(db, storeId, J)).toContain("Quantas unidades? (1 a 3)");
    await say("9");
    expect(await lastText(db, storeId, J)).toContain("Quantidade inválida");
    await say("2");
    expect(await lastText(db, storeId, J)).toContain("cupom");
    await say("ERRADO");
    expect(await lastText(db, storeId, J)).toContain("Cupom inválido");
    await say("vip10");
    const resumo = await lastText(db, storeId, J);
    expect(resumo).toContain("Subtotal: R$ 30,00");
    expect(resumo).toContain("Desconto: −R$ 3,00");
    expect(resumo).toContain("Total: R$ 27,00");
    await say("1");

    const order = (await db.query<any>("SELECT * FROM orders WHERE store_id = $1", [storeId]))[0];
    expect(order.status).toBe("pendente");
    expect(order.total_cents).toBe(2700);
    expect(order.pay_method).toBe("pix_mp");
    const pay = mp.payments.get(order.pay_id)!;
    expect(pay.req.idempotencyKey).toBe(order.id);                 // X-Idempotency-Key = id do pedido
    expect(pay.req.notificationUrl).toBe(`https://loja.exemplo.com/webhooks/mp/loja/${storeId}/${hookKey}`);
    expect(pay.req.expiresAt.getTime() - ctx.clock.now().getTime()).toBe(30 * 60_000); // expira em 30 min
    const box = await outboxFor(db, storeId, J);
    expect(box.some((m) => m.kind === "image" && m.payload.dataB64)).toBe(true);    // QR em imagem
    expect(box.some((m) => m.kind === "text" && m.payload.text === `00020126PIX${order.pay_id}`)).toBe(true); // copia e cola

    // ainda não pago: webhook não entrega
    const app = await buildServer(ctx);
    const hook = (id: string) => app.inject({ method: "POST", url: `/webhooks/mp/loja/${storeId}/${hookKey}?data.id=${id}&type=payment`, payload: { type: "payment", data: { id } } });
    expect((await hook(order.pay_id)).json().resultado).toBe("nao_aprovado");
    mp.approve(order.pay_id);
    expect((await hook(order.pay_id)).json().resultado).toBe("confirmado");

    const after = (await db.query<any>("SELECT * FROM orders WHERE id = $1", [order.id]))[0];
    expect(after.status).toBe("entregue");
    const sold = await db.query<any>("SELECT id FROM stock_items WHERE order_id = $1", [order.id]);
    expect(sold).toHaveLength(2);
    const delivered = (await outboxFor(db, storeId, J)).map((m) => m.payload.text ?? "");
    expect(delivered.some((t) => t.includes("conta1:senha1"))).toBe(true);
    expect(delivered.some((t) => t.includes("conta2:senha2"))).toBe(true);
    expect(delivered.some((t) => t.includes("conta3:senha3"))).toBe(false);
    expect((await db.one<any>("SELECT uses FROM coupons WHERE store_id = $1 AND code = 'VIP10'", [storeId])).uses).toBe(1);
    // aviso de venda no WhatsApp do lojista (pelo número central)
    const alert = await outboxFor(db, CENTRAL, jidOf(ownerPhone));
    expect(alert.some((m) => m.payload.text?.includes("Nova venda") && m.payload.text.includes("R$ 27,00"))).toBe(true);
    // pede avaliação e grava a nota
    await say("5");
    expect((await db.one<any>("SELECT stars FROM store_reviews WHERE order_id = $1", [order.id])).stars).toBe(5);
    await app.close();
  });

  it("webhook de loja com chave errada na URL é recusado", async () => {
    const t = await makeCtx(); close = t.close;
    const { storeId } = await seedStore(t.ctx);
    const app = await buildServer(t.ctx);
    const r = await app.inject({ method: "POST", url: `/webhooks/mp/loja/${storeId}/chave-errada-xxxxxxxxxxxxxxxxxxxxxxxx?data.id=1`, payload: {} });
    expect(r.statusCode).toBe(404);
    await app.close();
  });

  it("loja sem Pix configurado avisa o cliente; Pix por chave gera copia e cola e aprovação manual entrega", async () => {
    const t = await makeCtx(); close = t.close;
    const { ctx, db } = t;
    const { storeId, ownerPhone } = await seedStore(ctx, { mpToken: null });
    await seedProduct(ctx, storeId, { name: "Curso", type: "link", price: 4990, content: "https://curso.exemplo/acesso" });
    const C = "5511977776666";
    const say = (text: string) => handleStorefront(ctx, msg(storeId, C, text));
    for (const x of ["oi", "1", "1", "1", "0", "1"]) await say(x); // produto link: 1 por pedido, vai direto ao cupom
    expect(await lastText(db, storeId, jidOf(C))).toContain("ainda não ligou o recebimento");

    await db.query("UPDATE stores SET pix_key = 'loja@exemplo.com', pix_name = 'Loja Teste', pix_city = 'Extrema' WHERE id = $1", [storeId]);
    for (const x of ["oi", "1", "1", "1", "0", "1"]) await say(x); // produto link: 1 por pedido, vai direto ao cupom
    const order = (await db.query<any>("SELECT * FROM orders WHERE store_id = $1 AND pay_method = 'pix_chave'", [storeId]))[0];
    expect(order.copia_cola).toMatch(/^000201.*br\.gov\.bcb\.pix.*loja@exemplo\.com.*6304[0-9A-F]{4}$/);
    await say("1"); // já paguei
    const ownerBox = await outboxFor(db, CENTRAL, jidOf(ownerPhone));
    expect(ownerBox.some((m) => m.payload.text?.includes("aguardando aprovação"))).toBe(true);
    // lojista aprova pelo número central
    const { handleCentral } = await import("../src/bot/central.js");
    const code = order.id.replace(/-/g, "").slice(0, 8).toUpperCase();
    await handleCentral(ctx, msg(CENTRAL, ownerPhone, `aprovar ${code}`));
    expect((await db.one<any>("SELECT status FROM orders WHERE id = $1", [order.id])).status).toBe("entregue");
    expect((await outboxFor(db, storeId, jidOf(C))).some((m) => m.payload.text === "https://curso.exemplo/acesso")).toBe(true);
  });

  it("atendente pausa o bot naquela conversa e 'menu' devolve", async () => {
    const t = await makeCtx(); close = t.close;
    const { ctx, db } = t;
    const { storeId } = await seedStore(ctx);
    const C = "5511966665555";
    await handleStorefront(ctx, msg(storeId, C, "oi"));
    await handleStorefront(ctx, msg(storeId, C, "atendente"));
    const before = (await outboxFor(db, storeId, jidOf(C))).length;
    await handleStorefront(ctx, msg(storeId, C, "1"));
    await handleStorefront(ctx, msg(storeId, C, "alguém aí?"));
    expect((await outboxFor(db, storeId, jidOf(C))).length).toBe(before); // silêncio
    expect((await db.one<any>("SELECT COUNT(*)::int n FROM events WHERE kind = 'atendimento_humano'")).n).toBe(1);
    await handleStorefront(ctx, msg(storeId, C, "menu"));
    expect(await lastText(db, storeId, jidOf(C))).toContain("Catálogo");
  });

  it("pagar com saldo entrega na hora e debita", async () => {
    const t = await makeCtx(); close = t.close;
    const { ctx, db } = t;
    const { storeId } = await seedStore(ctx);
    await seedProduct(ctx, storeId, { price: 500, stock: ["codigo-ABC"] });
    const C = "5511955554444";
    await handleStorefront(ctx, msg(storeId, C, "oi"));
    await db.query("UPDATE customers SET balance_cents = 800 WHERE store_id = $1", [storeId]);
    for (const x of ["1", "1", "1", "0", "2"]) await handleStorefront(ctx, msg(storeId, C, x));
    expect((await db.one<any>("SELECT balance_cents FROM customers WHERE store_id = $1", [storeId])).balance_cents).toBe(300);
    expect((await outboxFor(db, storeId, jidOf(C))).some((m) => m.payload.text?.includes("codigo-ABC"))).toBe(true);
  });

  it("dono da plataforma existe como usuário só depois de falar com o central", async () => {
    const t = await makeCtx(); close = t.close;
    expect(await t.db.one("SELECT 1 FROM platform_users WHERE phone = $1", [OWNER])).toBeUndefined();
    await touchPlatformUser(t.ctx, t.db, { jid: jidOf(OWNER), phone: OWNER });
    expect(await t.db.one("SELECT 1 FROM platform_users WHERE phone = $1", [OWNER])).toBeTruthy();
  });
});
