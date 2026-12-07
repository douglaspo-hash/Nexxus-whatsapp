import { afterEach, describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { makeCtx, jidOf, lastText, msg, outboxFor, seedProduct, seedStore } from "./helpers.js";
import { HttpMpClient, verifyMpSignature, type MpClient, type PixRequest } from "../src/payments/mercadopago.js";
import { buildServer } from "../src/web/server.js";
import { createOrder, quote } from "../src/store/orders.js";
import { handleStorefront } from "../src/bot/storefront.js";
import { handleCentral } from "../src/bot/central.js";
import { runAction, renderSection } from "../src/web/panel.js";
import { runStoreExpiryNotices } from "../src/platform/platform.js";
import { planGroupPost } from "../src/store/promo.js";
import { enqueue } from "../src/outbox.js";
import { CENTRAL } from "../src/ctx.js";
import { ANTIBAN, groupGapMs } from "../src/antiban.js";

let close: (() => Promise<void>) | null = null;
afterEach(async () => { await close?.(); close = null; });

const okPixResponse = (id: number) => new Response(JSON.stringify({ id, point_of_interaction: { transaction_data: { qr_code: "000201PIX", qr_code_base64: "aGVsbG8=" } } }), { status: 201 });

describe("webhook Mercado Pago: x-signature", () => {
  it("valida o manifesto id:{data.id};request-id:{x-request-id};ts:{ts}; com HMAC-SHA256 calculado à mão", () => {
    const secret = "segredo-teste";
    const manifest = "id:98765;request-id:abc-123;ts:1733580000;";
    const v1 = createHmac("sha256", secret).update(manifest).digest("hex");
    const header = `ts=1733580000,v1=${v1}`;
    expect(verifyMpSignature({ secret, xSignature: header, xRequestId: "abc-123", dataId: "98765" })).toBe(true);
    // request-id diferente → manifesto diferente → recusa
    expect(verifyMpSignature({ secret, xSignature: header, xRequestId: "outro", dataId: "98765" })).toBe(false);
    // ts adulterado no cabeçalho → recusa
    expect(verifyMpSignature({ secret, xSignature: `ts=1733580001,v1=${v1}`, xRequestId: "abc-123", dataId: "98765" })).toBe(false);
    // assinatura antiga demais com tolerância ligada → recusa
    expect(verifyMpSignature({ secret, xSignature: header, xRequestId: "abc-123", dataId: "98765", nowMs: (1733580000 + 3600) * 1000, toleranceSec: 300 })).toBe(false);
  });

  it("webhook da plataforma: sem assinatura 401; assinado e repetido entrega/libera só uma vez", async () => {
    const t = await makeCtx(); close = t.close;
    const { ctx, db, mp } = t;
    const { touchPlatformUser, createStore, createPlanOrder } = await import("../src/platform/platform.js");
    const phone = "5535977776666";
    await touchPlatformUser(ctx, db, { jid: jidOf(phone), phone });
    await createStore(ctx, db, phone, "Loja Sig");
    const r = await createPlanOrder(ctx, phone, 1);
    mp.approve(r.pix.id);
    const app = await buildServer(ctx);
    const url = `/webhooks/mp/plataforma?data.id=${r.pix.id}&type=payment`;
    const sig = (rid: string) => `ts=1733580000,v1=${createHmac("sha256", "segredo-plataforma").update(`id:${r.pix.id};request-id:${rid};ts:1733580000;`).digest("hex")}`;
    expect((await app.inject({ method: "POST", url, payload: {} })).statusCode).toBe(401);
    const res = await Promise.all(["a", "b", "c", "d"].map((rid) => app.inject({ method: "POST", url, payload: {}, headers: { "x-signature": sig(rid), "x-request-id": rid } })));
    expect(res.every((x) => x.statusCode === 200)).toBe(true);
    expect(res.filter((x) => x.json().resultado === "confirmado")).toHaveLength(1);
    expect((await db.one<any>("SELECT COUNT(*)::int n FROM subscriptions WHERE source = 'pix'")).n).toBe(1);
    await app.close();
  });
});

describe("Pix do lojista (Mercado Pago)", () => {
  it("POST https://api.mercadopago.com/v1/payments com X-Idempotency-Key e expiração de 30 min", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fake = (async (url: string, init: RequestInit) => { calls.push({ url, init }); return okPixResponse(555); }) as unknown as typeof fetch;
    const client = new HttpMpClient(fake);
    const t = await makeCtx(); close = t.close;
    const { ctx } = t;
    // o app usa o cliente HTTP real (com fetch falso) para o pedido
    const captured: PixRequest[] = [];
    ctx.mp = { ...t.mp, createPix: (tok: string, req: PixRequest) => { captured.push(req); return client.createPix(tok, req); },
      getPayment: t.mp.getPayment.bind(t.mp), validateToken: t.mp.validateToken.bind(t.mp) } as MpClient;
    const { storeId } = await seedStore(ctx);
    const pid = await seedProduct(ctx, storeId, { stock: ["X"] });
    const C = "5511955554444";
    await handleStorefront(ctx, msg(storeId, C, "oi"));
    const r = await createOrder(ctx, { storeId, customerJid: jidOf(C), productId: pid, qty: 1 });
    expect(r.ok && r.kind).toBe("pix_mp");
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.mercadopago.com/v1/payments");
    expect(calls[0].init.method).toBe("POST");
    const h = calls[0].init.headers as Record<string, string>;
    expect(h["X-Idempotency-Key"]).toBe(captured[0].idempotencyKey);
    expect(h["X-Idempotency-Key"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(h.Authorization).toBe("Bearer APP_USR-lojista-token");
    const body = JSON.parse(String(calls[0].init.body));
    expect(body.payment_method_id).toBe("pix");
    expect(captured[0].expiresAt.getTime() - ctx.clock.now().getTime()).toBe(30 * 60_000);
    // 12:00 em São Paulo + 30 min, com fuso -03:00 no formato do Mercado Pago
    expect(body.date_of_expiration).toBe("2026-12-07T12:30:00.000-03:00");
    if (r.ok) expect(new Date(r.order.expires_at).getTime() - ctx.clock.now().getTime()).toBe(30 * 60_000);
  });

  it("queda/5xx no Mercado Pago: repete com a MESMA X-Idempotency-Key (não gera Pix duplicado); 4xx não repete", async () => {
    const keys: string[] = [];
    let n = 0;
    const fake = (async (_u: string, init: RequestInit) => {
      keys.push((init.headers as Record<string, string>)["X-Idempotency-Key"]);
      n++;
      if (n === 1) throw new TypeError("fetch failed");               // rede caiu
      if (n === 2) return new Response("{}", { status: 503 });         // MP instável
      return okPixResponse(777);
    }) as unknown as typeof fetch;
    const client = new HttpMpClient(fake, { sleep: async () => {} });
    const req: PixRequest = { amountCents: 1000, description: "x", externalReference: "pedido:1", notificationUrl: "https://x", expiresAt: new Date(), payerEmail: "a@b.c", idempotencyKey: "chave-fixa-1" };
    const r = await client.createPix("APP_USR-x", req);
    expect(r.id).toBe("777");
    expect(keys).toEqual(["chave-fixa-1", "chave-fixa-1", "chave-fixa-1"]);

    let m = 0;
    const bad = new HttpMpClient((async () => { m++; return new Response(JSON.stringify({ message: "invalid token" }), { status: 401 }); }) as unknown as typeof fetch, { sleep: async () => {} });
    await expect(bad.createPix("APP_USR-x", req)).rejects.toThrow(/HTTP 401/);
    expect(m).toBe(1);
  });
});

describe("token do Mercado Pago do lojista", () => {
  it("é gravado cifrado (nunca em texto puro no banco) e nunca aparece no painel nem nas mensagens", async () => {
    const t = await makeCtx(); close = t.close;
    const { ctx, db, mp } = t;
    const { storeId, ownerPhone } = await seedStore(ctx, { mpToken: null });
    const TOKEN = "APP_USR-1234567890123456-SEGREDO-DO-LOJISTA-abcdef";
    mp.validTokens.add(TOKEN);
    const r = await runAction(ctx, storeId, "sid", "config_mp", { token: { value: TOKEN }, segredo: { value: "assinatura-secreta-xyz" } }, "1.1.1.1");
    expect(r.error).toBeFalsy();
    const row = await db.one<any>("SELECT mp_token_enc, mp_webhook_secret_enc FROM stores WHERE id = $1", [storeId]);
    expect(row.mp_token_enc.startsWith("enc:v1:")).toBe(true);
    expect(ctx.crypto.decrypt(row.mp_token_enc)).toBe(TOKEN);
    // nenhuma tabela guarda o token em texto puro
    const dump = await db.query<{ t: string }>(`SELECT row_to_json(x)::text t FROM (SELECT * FROM stores) x UNION ALL SELECT row_to_json(e)::text FROM events e UNION ALL SELECT payload::text FROM outbox`);
    expect(dump.some((d) => d.t.includes("SEGREDO-DO-LOJISTA") || d.t.includes("assinatura-secreta-xyz"))).toBe(false);
    // painel (todas as seções) e bot não mostram o token
    for (const sec of ["visao", "config", "seguranca", "plano", "whatsapp"]) {
      const html = await renderSection(ctx, storeId, "csrf", sec, {}, null, false);
      expect(html.includes(TOKEN)).toBe(false);
      expect(html.includes("SEGREDO-DO-LOJISTA")).toBe(false);
    }
    await handleCentral(ctx, msg(CENTRAL, ownerPhone, "loja"));
    expect(await lastText(db, CENTRAL, jidOf(ownerPhone))).toContain("automático (Mercado Pago)");
    const all = await outboxFor(db, CENTRAL, jidOf(ownerPhone));
    expect(all.some((m) => JSON.stringify(m.payload).includes("SEGREDO"))).toBe(false);
  });
});

describe("plano vencido", () => {
  it("loja pausa quando o plano vence: cliente vê 'fechada', não gera pedido, lojista é avisado", async () => {
    const t = await makeCtx(); close = t.close;
    const { ctx, db } = t;
    const { storeId, ownerPhone } = await seedStore(ctx, { days: 1 });
    const pid = await seedProduct(ctx, storeId, { stock: ["A"] });
    const C = "5511933332222";
    await handleStorefront(ctx, msg(storeId, C, "oi"));
    expect(await lastText(db, storeId, jidOf(C))).toContain("Catálogo");
    t.clock.advance(25 * 3600_000); // venceu
    await handleStorefront(ctx, msg(storeId, C, "1"));
    expect(await lastText(db, storeId, jidOf(C))).toContain("temporariamente fechada");
    const q = await quote(ctx, db, { storeId, customerJid: jidOf(C), productId: pid, qty: 1 });
    expect(q.ok).toBe(false);
    const o = await createOrder(ctx, { storeId, customerJid: jidOf(C), productId: pid, qty: 1 });
    expect(o.ok).toBe(false);
    await runStoreExpiryNotices(ctx);
    const owner = await outboxFor(db, CENTRAL, jidOf(ownerPhone));
    expect(owner.some((m) => String(m.payload.text).includes("pausou porque o plano venceu"))).toBe(true);
  });
});

describe("antiban", () => {
  it("máx. 3 posts por grupo/dia, 3 a 8 min entre grupos, nada em grupo onde não é membro", async () => {
    const t = await makeCtx(); close = t.close;
    const { ctx, db, setRandom } = t;
    const { storeId } = await seedStore(ctx);
    const now = ctx.clock.now();
    for (const g of ["g1@g.us", "g2@g.us"]) await db.query("INSERT INTO wa_groups (session, jid, subject, is_member, updated_at) VALUES ($1,$2,$3,true,$4)", [storeId, g, g, now]);
    const plan = (g: string, k: string) => planGroupPost(ctx, { session: storeId, groupJid: g, slotKey: k, payload: { text: "promo" } });
    setRandom(0);
    const a = [await plan("g1@g.us", "1"), await plan("g1@g.us", "2"), await plan("g1@g.us", "3"), await plan("g1@g.us", "4")];
    expect(a.slice(0, 3).every((x) => x.ok)).toBe(true);
    expect(a[3]).toEqual({ ok: false, reason: "limite_diario" });
    setRandom(0.999);
    const b = await plan("g2@g.us", "1");
    expect(b.ok).toBe(true);
    const times = (await db.query<{ t: Date }>("SELECT scheduled_for t FROM promo_posts WHERE session = $1 ORDER BY scheduled_for", [storeId])).map((r) => new Date(r.t).getTime());
    for (let i = 1; i < times.length; i++) {
      const gap = times[i] - times[i - 1];
      expect(gap).toBeGreaterThanOrEqual(ANTIBAN.MIN_GAP_BETWEEN_GROUPS_MS);
      expect(gap).toBeLessThanOrEqual(ANTIBAN.MAX_GAP_BETWEEN_GROUPS_MS);
    }
    expect(groupGapMs(0)).toBe(3 * 60_000);
    expect(groupGapMs(1)).toBeLessThanOrEqual(8 * 60_000);
    expect(await plan("naoMembro@g.us", "1")).toEqual({ ok: false, reason: "nao_membro" });
  });

  it("só responde quem chamou primeiro: mensagem para quem nunca falou fica bloqueada", async () => {
    const t = await makeCtx(); close = t.close;
    const { ctx, db } = t;
    const { storeId } = await seedStore(ctx);
    const STRANGER = jidOf("5511900001111");
    expect(await enqueue(ctx, db, { session: storeId, jid: STRANGER, kind: "text", payload: { text: "promo" } })).toBe("bloqueado");
    expect(await enqueue(ctx, db, { session: CENTRAL, jid: STRANGER, kind: "text", payload: { text: "oi" } })).toBe("bloqueado");
    await handleStorefront(ctx, msg(storeId, "5511900001111", "oi"));
    expect(await enqueue(ctx, db, { session: storeId, jid: STRANGER, kind: "text", payload: { text: "agora pode" } })).toBe("pendente");
  });
});
