import { afterEach, describe, expect, it } from "vitest";
import { makeCtx, jidOf, lastText, msg, seedStore, seedProduct } from "./helpers.js";
import { buildServer } from "../src/web/server.js";
import { createLoginLink } from "../src/web/auth.js";
import { handleCentral } from "../src/bot/central.js";
import { handleStorefront } from "../src/bot/storefront.js";
import { CENTRAL } from "../src/ctx.js";

let close: (() => Promise<void>) | null = null;
afterEach(async () => { await close?.(); close = null; });

const OPS_KEY = "chave-ops-de-teste-1234567890";
const form = (o: Record<string, string>) => new URLSearchParams(o).toString();
const FORM = { "content-type": "application/x-www-form-urlencoded" };
const cookieOf = (res: { headers: Record<string, any> }, name: string) => {
  const raw = ([] as string[]).concat(res.headers["set-cookie"] ?? []).find((c) => c.startsWith(name + "="));
  return raw ? { value: raw.split(";")[0].slice(name.length + 1), raw } : null;
};
const csrfOf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? "";

describe("Painel do Dono: login", () => {
  it("rota de operações → link único → define senha → cookie HttpOnly Secure → login/logout", async () => {
    const t = await makeCtx(); close = t.close;
    const app = await buildServer(t.ctx);

    expect((await app.inject({ method: "GET", url: "/dono" })).headers.location).toBe("/dono/entrar");
    expect((await app.inject({ method: "POST", url: "/dono/ops/link-senha", headers: { "x-owner-key": "errada" } })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/dono/ops/link-senha" })).statusCode).toBe(401);
    const gen = await app.inject({ method: "POST", url: "/dono/ops/link-senha", headers: { "x-owner-key": OPS_KEY } });
    expect(gen.statusCode).toBe(200);
    const link = new URL(gen.json().link);
    expect(link.pathname).toBe("/dono/definir-senha");
    const k = link.searchParams.get("k")!;

    expect((await app.inject({ method: "GET", url: `/dono/definir-senha?k=${k}` })).statusCode).toBe(200);
    // senha curta é recusada e NÃO consome o link
    expect((await app.inject({ method: "POST", url: "/dono/definir-senha", headers: FORM, payload: form({ k, senha: "curta", senha2: "curta" }) })).statusCode).toBe(400);
    const set = await app.inject({ method: "POST", url: "/dono/definir-senha", headers: FORM, payload: form({ k, senha: "senha-forte-123", senha2: "senha-forte-123" }) });
    expect(set.statusCode).toBe(302);
    const c = cookieOf(set, "osid")!;
    expect(c.raw).toMatch(/HttpOnly/i);
    expect(c.raw).toMatch(/Secure/i);
    expect(c.raw).toMatch(/SameSite=Strict/i);
    // só o hash da senha fica no banco
    expect((await t.db.one<any>("SELECT v FROM settings WHERE k = 'owner_password'")).v).toMatch(/^scrypt\$/);
    // link já usado não serve de novo
    expect((await app.inject({ method: "GET", url: `/dono/definir-senha?k=${k}` })).statusCode).toBe(401);

    const home = await app.inject({ method: "GET", url: "/dono", cookies: { osid: c.value } });
    expect(home.statusCode).toBe(200);
    expect(home.body).toContain("Painel do Dono");

    expect((await app.inject({ method: "POST", url: "/dono/entrar", headers: FORM, payload: form({ senha: "errada-errada" }) })).statusCode).toBe(401);
    const login = await app.inject({ method: "POST", url: "/dono/entrar", headers: FORM, payload: form({ senha: "senha-forte-123" }) });
    expect(login.statusCode).toBe(302);
    const c2 = cookieOf(login, "osid")!;
    expect((await app.inject({ method: "GET", url: "/dono?s=saude", cookies: { osid: c2.value } })).statusCode).toBe(200);
    await app.inject({ method: "GET", url: "/dono/sair", cookies: { osid: c2.value } });
    expect((await app.inject({ method: "GET", url: "/dono", cookies: { osid: c2.value } })).headers.location).toBe("/dono/entrar");
    // todas as seções abrem sem erro
    for (const s of ["visao", "whatsapp", "grupos", "lojistas", "pagamentos", "config", "saude", "seguranca"]) {
      expect((await app.inject({ method: "GET", url: `/dono?s=${s}`, cookies: { osid: c.value } })).statusCode).toBe(200);
    }
    await app.close();
  });

  it("5 senhas erradas bloqueiam o IP por 15 min", async () => {
    const t = await makeCtx(); close = t.close;
    const app = await buildServer(t.ctx);
    const k = new URL((await app.inject({ method: "POST", url: "/dono/ops/link-senha", headers: { "x-owner-key": OPS_KEY } })).json().link).searchParams.get("k")!;
    await app.inject({ method: "POST", url: "/dono/definir-senha", headers: FORM, payload: form({ k, senha: "senha-forte-123", senha2: "senha-forte-123" }) });
    for (let i = 0; i < 5; i++) expect((await app.inject({ method: "POST", url: "/dono/entrar", headers: FORM, payload: form({ senha: "x" + i }) })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/dono/entrar", headers: FORM, payload: form({ senha: "senha-forte-123" }) })).statusCode).toBe(429);
    await app.close();
  });
});

async function ownerSession(t: Awaited<ReturnType<typeof makeCtx>>, app: Awaited<ReturnType<typeof buildServer>>) {
  const k = new URL((await app.inject({ method: "POST", url: "/dono/ops/link-senha", headers: { "x-owner-key": OPS_KEY } })).json().link).searchParams.get("k")!;
  const set = await app.inject({ method: "POST", url: "/dono/definir-senha", headers: FORM, payload: form({ k, senha: "senha-forte-123", senha2: "senha-forte-123" }) });
  const sid = cookieOf(set, "osid")!.value;
  const csrf = csrfOf((await app.inject({ method: "GET", url: "/dono?s=config", cookies: { osid: sid } })).body);
  if (!csrf) throw new Error("csrf não encontrado");
  return { sid, csrf };
}

describe("Painel do Dono: ações", () => {
  it("pausar lojista: bot da loja para de vender; reativar volta; CSRF obrigatório", async () => {
    const t = await makeCtx(); close = t.close;
    const { storeId } = await seedStore(t.ctx);
    await seedProduct(t.ctx, storeId, { stock: ["A"] });
    const app = await buildServer(t.ctx);
    const { sid, csrf } = await ownerSession(t, app);
    expect(csrf).not.toBe("");

    expect((await app.inject({ method: "POST", url: "/dono/acao/loja_pausar", cookies: { osid: sid }, headers: FORM, payload: form({ id: storeId }) })).statusCode).toBe(403);
    expect((await t.db.one<any>("SELECT blocked FROM stores WHERE id = $1", [storeId])).blocked).toBe(false);

    const r = await app.inject({ method: "POST", url: "/dono/acao/loja_pausar", cookies: { osid: sid }, headers: FORM, payload: form({ csrf, id: storeId }) });
    expect(r.statusCode).toBe(302);
    expect(decodeURIComponent(r.headers.location as string)).toContain("pausada");
    expect((await t.db.one<any>("SELECT blocked FROM stores WHERE id = $1", [storeId])).blocked).toBe(true);
    const C = "5511966667777";
    await handleStorefront(t.ctx, msg(storeId, C, "oi"));
    expect(await lastText(t.db, storeId, jidOf(C))).toContain("temporariamente fechada");

    await app.inject({ method: "POST", url: "/dono/acao/loja_pausar", cookies: { osid: sid }, headers: FORM, payload: form({ csrf, id: storeId }) });
    expect((await t.db.one<any>("SELECT blocked FROM stores WHERE id = $1", [storeId])).blocked).toBe(false);

    // estender dias e excluir (com confirmação)
    const before = new Date((await t.db.one<any>("SELECT expires_at FROM stores WHERE id = $1", [storeId])).expires_at).getTime();
    await app.inject({ method: "POST", url: "/dono/acao/loja_estender", cookies: { osid: sid }, headers: FORM, payload: form({ csrf, id: storeId, dias: "10" }) });
    const after = new Date((await t.db.one<any>("SELECT expires_at FROM stores WHERE id = $1", [storeId])).expires_at).getTime();
    expect(after - before).toBe(10 * 86_400_000);
    await app.inject({ method: "POST", url: "/dono/acao/loja_excluir", cookies: { osid: sid }, headers: FORM, payload: form({ csrf, id: storeId, confirmar: "errado" }) });
    expect(await t.db.one("SELECT 1 FROM stores WHERE id = $1", [storeId])).toBeTruthy();
    await app.inject({ method: "POST", url: "/dono/acao/loja_excluir", cookies: { osid: sid }, headers: FORM, payload: form({ csrf, id: storeId, confirmar: storeId }) });
    expect(await t.db.one("SELECT 1 FROM stores WHERE id = $1", [storeId])).toBeFalsy();
    await app.close();
  });

  it("configurações: dias de teste e preço do plano mudam o que o bot mostra", async () => {
    const t = await makeCtx(); close = t.close;
    const app = await buildServer(t.ctx);
    const { sid, csrf } = await ownerSession(t, app);
    await app.inject({ method: "POST", url: "/dono/acao/config_salvar", cookies: { osid: sid }, headers: FORM, payload: form({ csrf, teste: "3", bonus: "10", suporte: "Suporte: seg a sex", intro: "" }) });
    await app.inject({ method: "POST", url: "/dono/acao/plano_salvar", cookies: { osid: sid }, headers: FORM, payload: form({ csrf, id: "1", nome: "Mensal", dias: "30", preco: "14,90", selo: "", ativo: "on" }) });
    expect(t.ctx.config.trialDays).toBe(3);
    const P = "5535900009999";
    await handleCentral(t.ctx, msg(CENTRAL, P, "oi"));
    const menu = await lastText(t.db, CENTRAL, jidOf(P));
    expect(menu).toContain("R$ 14,90/mês");
    expect(menu).toContain("Teste grátis por 3 dia(s)");
    await app.close();
  });
});

describe("Central da Loja (painel do lojista)", () => {
  it("acesso por link de 20 min (uso único) → cookie → criar produto pelo painel", async () => {
    const t = await makeCtx(); close = t.close;
    const { storeId, ownerPhone } = await seedStore(t.ctx);
    // o link vem do bot: menu principal → 7
    await handleCentral(t.ctx, msg(CENTRAL, ownerPhone, "oi"));
    expect(await lastText(t.db, CENTRAL, jidOf(ownerPhone))).toContain("*7* 🖥 Central da Loja");
    await handleCentral(t.ctx, msg(CENTRAL, ownerPhone, "7"));
    const text = await lastText(t.db, CENTRAL, jidOf(ownerPhone));
    const url = new URL(/https:\/\/\S+\/painel\/entrar\?k=\S+/.exec(text)![0]);
    const app = await buildServer(t.ctx);

    const enter = await app.inject({ method: "GET", url: url.pathname + url.search });
    expect(enter.statusCode).toBe(302);
    const sid = cookieOf(enter, "sid")!;
    expect(sid.raw).toMatch(/HttpOnly/i);
    expect((await app.inject({ method: "GET", url: url.pathname + url.search })).statusCode).toBe(401); // uso único

    // link vencido (21 min) não entra
    const old = await createLoginLink(t.ctx, storeId);
    t.clock.advance(21 * 60_000);
    expect((await app.inject({ method: "GET", url: new URL(old).pathname + new URL(old).search })).statusCode).toBe(401);

    const page = await app.inject({ method: "GET", url: "/painel?s=produtos", cookies: { sid: sid.value } });
    expect(page.statusCode).toBe(200);
    const csrf = csrfOf(page.body);
    const r = await app.inject({ method: "POST", url: "/painel/acao/produto_criar", cookies: { sid: sid.value }, headers: FORM,
      payload: form({ csrf, nome: "Netflix 30 dias", preco: "19,90", tipo: "estoque", categoria: "", descricao: "Tela própria" }) });
    expect(r.statusCode).toBe(302);
    expect(decodeURIComponent(r.headers.location as string)).toContain("Produto criado");
    const p = await t.db.one<any>("SELECT name, price_cents, type, active FROM products WHERE store_id = $1", [storeId]);
    expect(p).toEqual({ name: "Netflix 30 dias", price_cents: 1990, type: "estoque", active: true });
    // todas as seções abrem
    for (const s of ["visao", "whatsapp", "produtos", "vendas", "clientes", "cupons", "grupos", "avaliacoes", "divulgar", "config", "plano", "indicacao", "seguranca"]) {
      expect((await app.inject({ method: "GET", url: `/painel?s=${s}`, cookies: { sid: sid.value } })).statusCode).toBe(200);
    }
    expect((await app.inject({ method: "GET", url: "/painel/vendas.csv", cookies: { sid: sid.value } })).statusCode).toBe(200);
    await app.close();
  });

  it("renovar pelo painel: gera Pix da plataforma (QR + copia e cola) e 'Já paguei' libera os dias", async () => {
    const t = await makeCtx(); close = t.close;
    const { storeId } = await seedStore(t.ctx, { days: 5 });
    const app = await buildServer(t.ctx);
    const link = new URL(await createLoginLink(t.ctx, storeId));
    const sid = cookieOf(await app.inject({ method: "GET", url: link.pathname + link.search }), "sid")!.value;
    const csrf = csrfOf((await app.inject({ method: "GET", url: "/painel?s=plano", cookies: { sid } })).body);
    await app.inject({ method: "POST", url: "/painel/acao/plano_pagar", cookies: { sid }, headers: FORM, payload: form({ csrf, plano: "1", cupom: "" }) });
    const pageHtml = (await app.inject({ method: "GET", url: "/painel?s=plano", cookies: { sid } })).body;
    expect(pageHtml).toContain("data:image/png;base64");
    expect(pageHtml).toContain("Pix copia e cola");
    const order = await t.db.one<any>("SELECT id, pay_id FROM platform_orders WHERE store_id = $1", [storeId]);
    const before = new Date((await t.db.one<any>("SELECT expires_at FROM stores WHERE id = $1", [storeId])).expires_at).getTime();
    t.mp.approve(order.pay_id);
    const r = await app.inject({ method: "POST", url: "/painel/acao/plano_verificar", cookies: { sid }, headers: FORM, payload: form({ csrf, id: order.id }) });
    expect(decodeURIComponent(r.headers.location as string)).toContain("Pagamento confirmado");
    const after = new Date((await t.db.one<any>("SELECT expires_at FROM stores WHERE id = $1", [storeId])).expires_at).getTime();
    expect(after - before).toBe(30 * 86_400_000);
    await app.close();
  });
});

describe("menus do bot", () => {
  it("admin no WhatsApp: '0 ⬅️ Painel' nas sublistas volta ao painel admin; no painel volta ao menu", async () => {
    const t = await makeCtx(); close = t.close;
    const { OWNER } = await import("./helpers.js");
    const say = async (text: string) => { await handleCentral(t.ctx, msg(CENTRAL, OWNER, text)); return lastText(t.db, CENTRAL, jidOf(OWNER)); };
    expect(await say("oi")).toContain("*9* 👑 Painel admin");
    expect(await say("9")).toContain("Painel da plataforma");
    expect(await say("1")).toContain("*0* ⬅️ Painel");
    expect(await say("0")).toContain("Painel da plataforma");
    expect(await say("0")).toContain("*1* 🚀 Criar minha loja");
  });
});
