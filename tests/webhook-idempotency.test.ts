import { afterEach, describe, expect, it } from "vitest";
import { makeCtx, jidOf, outboxFor, seedProduct, seedStore, msg } from "./helpers.js";
import { buildServer } from "../src/web/server.js";
import { signMpManifest, verifyMpSignature } from "../src/payments/mercadopago.js";
import { createOrder } from "../src/store/orders.js";
import { createPlanOrder, touchPlatformUser, createStore, getStore } from "../src/platform/platform.js";
import { handleStorefront } from "../src/bot/storefront.js";
import { CENTRAL } from "../src/ctx.js";

let close: (() => Promise<void>) | null = null;
afterEach(async () => { await close?.(); close = null; });

describe("assinatura x-signature do Mercado Pago", () => {
  it("aceita assinatura correta e recusa adulterada, sem cabeçalho ou com outro id", () => {
    const sig = signMpManifest("s3gr3d0", "123456", "req-1", "1700000000");
    expect(verifyMpSignature({ secret: "s3gr3d0", xSignature: sig, xRequestId: "req-1", dataId: "123456" })).toBe(true);
    expect(verifyMpSignature({ secret: "s3gr3d0", xSignature: sig, xRequestId: "req-1", dataId: "999" })).toBe(false);
    expect(verifyMpSignature({ secret: "outro", xSignature: sig, xRequestId: "req-1", dataId: "123456" })).toBe(false);
    expect(verifyMpSignature({ secret: "s3gr3d0", xSignature: undefined, xRequestId: "req-1", dataId: "123456" })).toBe(false);
    expect(verifyMpSignature({ secret: "s3gr3d0", xSignature: sig.replace(/.$/, (c) => (c === "0" ? "1" : "0")), xRequestId: "req-1", dataId: "123456" })).toBe(false);
  });
});

describe("idempotência do webhook", () => {
  it("plano: webhook repetido (e simultâneo) soma os dias uma vez só", async () => {
    const t = await makeCtx(); close = t.close;
    const { ctx, db, mp } = t;
    const phone = "5535922223333";
    await touchPlatformUser(ctx, db, { jid: jidOf(phone), phone });
    const s = await createStore(ctx, db, phone, "Minha Loja");
    const r = await createPlanOrder(ctx, phone, 1);
    expect(r.amount).toBe(999);
    const app = await buildServer(ctx);
    const call = (id: string, sig = true) => app.inject({
      method: "POST", url: `/webhooks/mp/plataforma?data.id=${id}&type=payment`,
      headers: sig ? { "x-signature": signMpManifest("segredo-plataforma", id, "req-9", "1700000000"), "x-request-id": "req-9" } : {},
      payload: { type: "payment", data: { id } },
    });
    expect((await call(r.pix.id, false)).statusCode).toBe(401);          // sem assinatura
    expect((await call(r.pix.id)).json().resultado).toBe("nao_aprovado"); // ainda pendente
    mp.approve(r.pix.id);
    const results = await Promise.all([call(r.pix.id), call(r.pix.id), call(r.pix.id)]);
    expect(results.map((x) => x.json().resultado).filter((x) => x === "confirmado")).toHaveLength(1);
    expect((await call(r.pix.id)).json().resultado).toBe("ja_processado");
    const store = await getStore(db, s.id);
    const days = (new Date(store!.expires_at).getTime() - ctx.clock.now().getTime()) / 86_400_000;
    expect(days).toBe(30);
    expect((await db.one<any>("SELECT COUNT(*)::int n FROM subscriptions WHERE source = 'pix'")).n).toBe(1);
    expect((await outboxFor(db, CENTRAL, jidOf(phone))).filter((m) => m.payload.text?.includes("Pagamento confirmado"))).toHaveLength(1);
    await app.close();
  });

  it("plano: valor pago menor que o cobrado não libera", async () => {
    const t = await makeCtx(); close = t.close;
    const { ctx, db, mp } = t;
    const phone = "5535933334444";
    await touchPlatformUser(ctx, db, { jid: jidOf(phone), phone });
    await createStore(ctx, db, phone, "Loja X");
    const r = await createPlanOrder(ctx, phone, 1);
    mp.approve(r.pix.id, 100);
    const { confirmPlatformPayment } = await import("../src/platform/platform.js");
    expect(await confirmPlatformPayment(ctx, r.pix.id)).toBe("valor_incorreto");
    expect((await db.one<any>("SELECT status FROM platform_orders WHERE pay_id = $1", [r.pix.id])).status).toBe("pendente");
  });

  it("loja: 3 webhooks simultâneos + rotina de consulta → uma entrega só", async () => {
    const t = await makeCtx(); close = t.close;
    const { ctx, db, mp } = t;
    const { storeId, hookKey } = await seedStore(ctx);
    const pid = await seedProduct(ctx, storeId, { stock: ["A", "B", "C", "D"] });
    const C = "5511944443333";
    await handleStorefront(ctx, msg(storeId, C, "oi"));
    const r = await createOrder(ctx, { storeId, customerJid: jidOf(C), productId: pid, qty: 2 });
    if (!r.ok || r.kind !== "pix_mp") throw new Error("esperava Pix MP");
    mp.approve(r.order.pay_id!);
    const app = await buildServer(ctx);
    const url = `/webhooks/mp/loja/${storeId}/${hookKey}?data.id=${r.order.pay_id}&type=payment`;
    const res = await Promise.all([1, 2, 3].map(() => app.inject({ method: "POST", url, payload: {} })));
    expect(res.every((x) => x.statusCode === 200)).toBe(true);
    const { runPendingOrders } = await import("../src/store/orders.js");
    t.clock.advance(2 * 60_000);
    await runPendingOrders(ctx);
    expect((await db.one<any>("SELECT COUNT(*)::int n FROM deliveries")).n).toBe(1);
    expect((await db.one<any>("SELECT COUNT(*)::int n FROM stock_items WHERE order_id IS NOT NULL")).n).toBe(2);
    const items = (await outboxFor(db, storeId, jidOf(C))).filter((m) => /^\*\d\/2\*/.test(m.payload.text ?? ""));
    expect(items).toHaveLength(2);
    await app.close();
  });

  it("loja com assinatura secreta cadastrada exige x-signature válida", async () => {
    const t = await makeCtx(); close = t.close;
    const { ctx, db } = t;
    const { storeId, hookKey } = await seedStore(ctx);
    await db.query("UPDATE stores SET mp_webhook_secret_enc = $2 WHERE id = $1", [storeId, ctx.crypto.encrypt("segredo-loja")]);
    const app = await buildServer(ctx);
    const url = `/webhooks/mp/loja/${storeId}/${hookKey}?data.id=555&type=payment`;
    expect((await app.inject({ method: "POST", url, payload: {} })).statusCode).toBe(401);
    const ok = await app.inject({ method: "POST", url, payload: {}, headers: { "x-signature": signMpManifest("segredo-loja", "555", "r1", "1700000000"), "x-request-id": "r1" } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().resultado).toBe("desconhecido");
    await app.close();
  });
});
