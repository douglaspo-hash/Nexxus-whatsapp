import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import cookie from "@fastify/cookie";
import formbody from "@fastify/formbody";
import multipart from "@fastify/multipart";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { timingSafeEqual } from "node:crypto";
import QRCode from "qrcode";
import type { AppCtx } from "../ctx.js";
import { BRAND } from "../brand.js";
import { consumeLoginLink, getSession, SESSION_DAYS } from "./auth.js";
import { esc, page } from "./html.js";
import { renderSection, runAction, salesCsv, type Fields } from "./panel.js";
import { verifyMpSignature } from "../payments/mercadopago.js";
import { confirmPlatformPayment, getStore } from "../platform/platform.js";
import { confirmStorePayment } from "../store/orders.js";
import { sha256 } from "../lib/crypto.js";
import { waStatusLabel } from "../bot/texts.js";
import { CENTRAL } from "../ctx.js";
import { healthSnapshot } from "../health.js";
import { recordError } from "../errors.js";
import { renderOwner, runOwnerAction } from "./owner.js";
import {
  consumeSetupLink, createOwnerSession, createOwnerSetupLink, getOwnerSession, LoginLimiter, OWNER_MIN_PASSWORD, OWNER_SESSION_DAYS,
  ownerPasswordHash, setupTokenValid, verifyPassword,
} from "./owner-auth.js";

/** Corpo do formulário → Fields (aceita urlencoded e multipart). */
function fieldsOf(body: unknown): Fields {
  const out: Fields = {};
  for (const [k, v] of Object.entries((body ?? {}) as Record<string, unknown>)) out[k] = typeof v === "string" ? { value: v } : (v as any);
  return out;
}
const fv = (b: Fields, k: string) => (typeof b[k]?.value === "string" ? String(b[k]!.value) : "");
const safeEq = (a: string, b: string) => a.length === b.length && a.length > 0 && timingSafeEqual(Buffer.from(a), Buffer.from(b));

const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "public");

/** Extrai id e tipo da notificação do Mercado Pago (query ?data.id=&type= ou corpo JSON). */
function mpNotification(req: FastifyRequest): { id: string | null; type: string | null } {
  const q = req.query as Record<string, string>;
  const body = (req.body ?? {}) as any;
  const id = q["data.id"] ?? q.id ?? body?.data?.id ?? null;
  const type = q.type ?? q.topic ?? body?.type ?? body?.topic ?? null;
  return { id: id != null ? String(id) : null, type };
}

export async function buildServer(ctx: AppCtx, opts: { logger?: boolean } = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: opts.logger ?? false, trustProxy: true, bodyLimit: 20 * 1024 * 1024 });
  await app.register(cookie);
  await app.register(formbody);
  await app.register(multipart, {
    attachFieldsToBody: true,
    limits: { fileSize: 16 * 1024 * 1024, files: 3, fields: 40 },
    onFile: async (part: any) => { part.value = await part.toBuffer(); },
  });
  const secure = ctx.config.publicUrl.startsWith("https://");
  const limiter = new LoginLimiter();

  // erro inesperado numa rota: registra e responde 500 (o processo continua de pé)
  app.setErrorHandler(async (err, req, reply) => {
    const status = (err as any).statusCode && (err as any).statusCode < 500 ? (err as any).statusCode : 500;
    if (status >= 500) await recordError(ctx, `http ${req.method} ${req.routeOptions?.url ?? req.url.split("?")[0]}`, err);
    return reply.code(status).send(status >= 500 ? { ok: false, erro: "erro interno" } : { ok: false, erro: String((err as any)?.message ?? "requisição inválida") });
  });

  app.addHook("onSend", async (_req, reply) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("referrer-policy", "no-referrer");
    reply.header("x-frame-options", "DENY");
    if (secure) reply.header("strict-transport-security", "max-age=31536000");
  });

  // Saúde barata (sem banco): usada pelo Render e pelo ping externo a cada 10 min para não dormir.
  app.get("/health", async (_req, reply) => reply.header("cache-control", "no-store").send({ ok: true, uptime: Math.round(process.uptime()) }));
  app.get("/saude", async () => ({ ok: true }));
  // Prontidão: banco respondendo (SELECT 1 com timeout). Sessões do WhatsApp entram como informação, sem derrubar a prontidão
  // (senão o Render reiniciaria o serviço só porque um número caiu).
  app.get("/ready", async (_req, reply) => {
    const h = await healthSnapshot(ctx);
    const central = h.sessions.find((x) => x.session === CENTRAL);
    return reply.code(h.db.ok ? 200 : 503).header("cache-control", "no-store").send({
      ok: h.db.ok, db: { ok: h.db.ok, latenciaMs: h.db.latencyMs },
      whatsapp: { central: central ? (central.connected ? "conectado" : central.waitingQr ? "aguardando_qr" : "desconectado") : "nao_iniciado",
        sessoes: h.sessions.length, conectadas: h.sessions.filter((x) => x.connected).length },
      fila: { pendente: h.outbox.pendente, erro: h.outbox.erro, atrasadas: h.outbox.atrasadas },
    });
  });
  app.get("/static/:file", async (req, reply) => {
    const name = (req.params as any).file as string;
    if (!/^[\w.-]+\.(png|svg|jpg|ico)$/.test(name)) return reply.code(404).send();
    try {
      const data = await readFile(join(PUBLIC_DIR, name));
      return reply.header("cache-control", "public, max-age=86400").type(name.endsWith(".svg") ? "image/svg+xml" : name.endsWith(".png") ? "image/png" : "image/jpeg").send(data);
    } catch { return reply.code(404).send(); }
  });
  app.get("/", async (_req, reply) => reply.type("text/html").send(page(BRAND.name, `<main style="max-width:620px;margin:60px auto;text-align:center">
    <img src="${BRAND.logoPath}" width="96" style="border-radius:24px"><h1 style="font-size:34px;margin:18px 0 6px">${esc(BRAND.name)}</h1><p class="muted" style="font-size:17px">${esc(BRAND.slogan)}</p></main>`)));

  // ── Central da Loja ──
  const sessionOf = async (req: FastifyRequest) => getSession(ctx, req.cookies?.sid);

  app.get("/painel/entrar", async (req, reply) => {
    const k = (req.query as any).k as string;
    const r = await consumeLoginLink(ctx, k, req.ip);
    if (!r) return reply.code(401).type("text/html").send(page("Link expirado", `<main style="max-width:560px;margin:60px auto"><h1>🔒 Link expirado ou já usado</h1><p>Peça um novo no bot da plataforma: <b>🏪 Minha loja → 🖥 ${esc(BRAND.storeHubName)}</b>. O link vale 20 minutos e funciona uma vez só.</p></main>`));
    reply.setCookie("sid", r.sid, { path: "/", httpOnly: true, sameSite: "strict", secure, maxAge: SESSION_DAYS * 86400 });
    return reply.redirect("/painel");
  });

  app.get("/painel", async (req, reply) => {
    const s = await sessionOf(req);
    if (!s) return reply.redirect("/painel/entrar");
    const q = req.query as Record<string, string>;
    return reply.type("text/html").send(await renderSection(ctx, s.store_id, s.csrf, q.s || "visao", q, q.msg ?? null, q.err === "1"));
  });

  app.get("/painel/whatsapp/qr.json", async (req, reply) => {
    const s = await sessionOf(req);
    if (!s) return reply.code(401).send({ error: "sessão expirada" });
    const store = await getStore(ctx.db, s.store_id);
    const qr = ctx.wa.qr?.(s.store_id) ?? null;
    return reply.header("cache-control", "no-store").send({
      status: store?.wa_status, label: store?.wa_status === "conectado" ? `✅ Conectado +${store.wa_phone}` : waStatusLabel(store?.wa_status ?? ""),
      qr: qr ? await QRCode.toDataURL(qr, { margin: 1, width: 280 }) : null,
    });
  });

  app.get("/painel/vendas.csv", async (req, reply) => {
    const s = await sessionOf(req);
    if (!s) return reply.code(401).send();
    return reply.header("content-disposition", 'attachment; filename="vendas.csv"').type("text/csv; charset=utf-8").send(await salesCsv(ctx, s.store_id));
  });

  app.post("/painel/acao/:acao", async (req, reply) => {
    const s = await sessionOf(req);
    if (!s) return reply.redirect("/painel/entrar");
    const fields = fieldsOf(req.body);
    if (!safeEq(fv(fields, "csrf"), s.csrf)) return reply.code(403).send("CSRF inválido. Recarregue a página.");
    const r = await runAction(ctx, s.store_id, s.sid_hash, (req.params as any).acao, fields, req.ip);
    return reply.redirect(`/painel?s=${r.section}&msg=${encodeURIComponent(r.flash)}${r.error ? "&err=1" : ""}`);
  });

  app.get("/painel/sair", async (req, reply) => {
    if (req.cookies?.sid) await ctx.db.query("DELETE FROM panel_sessions WHERE sid_hash = $1", [sha256(req.cookies.sid)]);
    reply.clearCookie("sid", { path: "/" });
    return reply.type("text/html").send(page("Saiu", `<main style="max-width:560px;margin:60px auto"><h1>👋 Você saiu</h1><p>Para entrar de novo, peça um link no bot da plataforma.</p></main>`));
  });

  // ── Painel do Dono da Plataforma (/dono) ──
  const ownerOf = async (req: FastifyRequest) => getOwnerSession(ctx, req.cookies?.osid);
  const setOwnerCookie = (reply: any, sid: string) =>
    reply.setCookie("osid", sid, { path: "/dono", httpOnly: true, sameSite: "strict", secure, maxAge: OWNER_SESSION_DAYS * 86400 });
  const ownerPage = (title: string, inner: string) => page(title, `<main style="max-width:440px;margin:40px auto;padding:16px">
<div style="text-align:center"><img src="${BRAND.logoPath}" width="64" style="border-radius:18px"><h1 style="font-size:22px">${esc(BRAND.name)} · Painel do Dono</h1></div>${inner}</main>`);

  // Rota de operações: gera o link de uso único para definir/redefinir a senha. Exige o cabeçalho x-owner-key = OWNER_PANEL_KEY.
  app.post("/dono/ops/link-senha", async (req, reply) => {
    const key = String(req.headers["x-owner-key"] ?? "");
    if (!ctx.config.ownerPanelKey) return reply.code(404).send({ ok: false });
    if (!safeEq(key, ctx.config.ownerPanelKey)) { await new Promise((r) => setTimeout(r, 500)); return reply.code(401).send({ ok: false }); }
    return reply.header("cache-control", "no-store").send({ ok: true, link: await createOwnerSetupLink(ctx), validoMinutos: 30 });
  });

  app.get("/dono/definir-senha", async (req, reply) => {
    const k = String((req.query as any).k ?? "");
    if (!(await setupTokenValid(ctx, k))) return reply.code(401).type("text/html").send(ownerPage("Link expirado", `<div class="card warn">🔒 Link expirado ou já usado. Gere outro pela rota de operações (README → Painel do Dono).</div>`));
    return reply.type("text/html").header("cache-control", "no-store").send(ownerPage("Definir senha", `<form method="post" action="/dono/definir-senha" class="card">
<input type="hidden" name="k" value="${esc(k)}"><label>Nova senha (mín. ${OWNER_MIN_PASSWORD} caracteres)</label><input type="password" name="senha" required minlength="${OWNER_MIN_PASSWORD}" autocomplete="new-password" style="width:100%">
<label>Repita a senha</label><input type="password" name="senha2" required minlength="${OWNER_MIN_PASSWORD}" autocomplete="new-password" style="width:100%"><br><br><button style="width:100%">Salvar senha e entrar</button></form>`));
  });

  app.post("/dono/definir-senha", async (req, reply) => {
    const b = fieldsOf(req.body);
    const k = fv(b, "k");
    if (fv(b, "senha") !== fv(b, "senha2")) return reply.code(400).type("text/html").send(ownerPage("Erro", `<div class="card warn">As senhas não conferem. <a href="/dono/definir-senha?k=${encodeURIComponent(k)}">Voltar</a></div>`));
    const r = await consumeSetupLink(ctx, k, fv(b, "senha"), req.ip);
    if ("error" in r) return reply.code(400).type("text/html").send(ownerPage("Erro", `<div class="card warn">${esc(r.error)}</div>`));
    setOwnerCookie(reply, r.sid);
    return reply.redirect("/dono");
  });

  app.get("/dono/entrar", async (_req, reply) => {
    const has = !!(await ownerPasswordHash(ctx));
    return reply.type("text/html").send(ownerPage("Entrar", has
      ? `<form method="post" action="/dono/entrar" class="card"><label>Senha</label><input type="password" name="senha" required autocomplete="current-password" style="width:100%"><br><br><button style="width:100%">Entrar</button></form>`
      : `<div class="card warn">Senha ainda não definida. Use o link de uso único mostrado no log da primeira inicialização ou gere um pela rota de operações (README → Painel do Dono).</div>`));
  });

  app.post("/dono/entrar", async (req, reply) => {
    if (limiter.blocked(req.ip)) return reply.code(429).type("text/html").send(ownerPage("Aguarde", `<div class="card warn">Muitas tentativas. Tente de novo em 15 minutos.</div>`));
    const stored = await ownerPasswordHash(ctx);
    const pw = fv(fieldsOf(req.body), "senha");
    if (!stored || !(await verifyPassword(pw, stored))) {
      limiter.fail(req.ip);
      return reply.code(401).type("text/html").send(ownerPage("Senha incorreta", `<div class="card warn">Senha incorreta. <a href="/dono/entrar">Tentar de novo</a></div>`));
    }
    limiter.reset(req.ip);
    setOwnerCookie(reply, await createOwnerSession(ctx, req.ip));
    return reply.redirect("/dono");
  });

  app.get("/dono", async (req, reply) => {
    const s = await ownerOf(req);
    if (!s) return reply.redirect("/dono/entrar");
    const q = req.query as Record<string, string>;
    return reply.type("text/html").header("cache-control", "no-store").send(await renderOwner(ctx, s.csrf, q.s || "visao", q, q.msg ?? null, q.err === "1"));
  });

  app.get("/dono/whatsapp/qr.json", async (req, reply) => {
    if (!(await ownerOf(req))) return reply.code(401).send({ error: "sessão expirada" });
    const info = ctx.wa.status?.().find((x) => x.session === CENTRAL) ?? null;
    const qr = ctx.wa.qr?.(CENTRAL) ?? null;
    const phone = (await ctx.db.one<{ v: string }>("SELECT v FROM settings WHERE k = 'central_phone'"))?.v ?? null;
    return reply.header("cache-control", "no-store").send({
      connected: !!info?.connected,
      label: info?.connected ? `🟢 conectado${phone ? " +" + phone : ""}` : qr ? "🟡 aguardando leitura do QR Code" : info?.running ? "🔴 reconectando…" : "⚪ desconectado",
      qr: qr ? await QRCode.toDataURL(qr, { margin: 1, width: 280 }) : null,
    });
  });

  app.post("/dono/acao/:acao", async (req, reply) => {
    const s = await ownerOf(req);
    if (!s) return reply.redirect("/dono/entrar");
    const fields = fieldsOf(req.body);
    if (!safeEq(fv(fields, "csrf"), s.csrf)) return reply.code(403).send("CSRF inválido. Recarregue a página.");
    const r = await runOwnerAction(ctx, s.sid_hash, (req.params as any).acao, fields, req.ip);
    return reply.redirect(`/dono?s=${r.section}&msg=${encodeURIComponent(r.flash)}${r.error ? "&err=1" : ""}`);
  });

  app.get("/dono/sair", async (req, reply) => {
    if (req.cookies?.osid) await ctx.db.query("DELETE FROM owner_sessions WHERE sid_hash = $1", [sha256(req.cookies.osid)]);
    reply.clearCookie("osid", { path: "/dono" });
    return reply.redirect("/dono/entrar");
  });

  // ── Webhooks do Mercado Pago ──
  // Plataforma (planos): assinatura x-signature OBRIGATÓRIA + consulta GET /v1/payments/{id}.
  app.post("/webhooks/mp/plataforma", async (req, reply) => {
    const n = mpNotification(req);
    const valid = verifyMpSignature({
      secret: ctx.config.platformMpWebhookSecret, xSignature: req.headers["x-signature"] as string, xRequestId: req.headers["x-request-id"] as string,
      dataId: n.id ?? undefined,
    });
    if (!valid) return reply.code(401).send({ ok: false });
    if (!n.id || (n.type && n.type !== "payment")) return reply.send({ ok: true, ignorado: true });
    try {
      const r = await confirmPlatformPayment(ctx, n.id);
      return reply.send({ ok: true, resultado: r });
    } catch (e) {
      await recordError(ctx, "webhook:plataforma", e);
      return reply.code(500).send({ ok: false }); // o Mercado Pago tenta de novo
    }
  });

  // Loja: URL com chave secreta por loja; x-signature validada quando o lojista cadastrou a assinatura;
  // a confirmação SEMPRE vem da consulta ao Mercado Pago com o token do lojista (status + valor + referência).
  app.post("/webhooks/mp/loja/:id/:key", async (req, reply) => {
    const { id, key } = req.params as { id: string; key: string };
    const store = await getStore(ctx.db, id);
    if (!store || key.length !== store.hook_key.length || !timingSafeEqual(Buffer.from(key), Buffer.from(store.hook_key))) return reply.code(404).send({ ok: false });
    const n = mpNotification(req);
    if (store.mp_webhook_secret_enc) {
      const valid = verifyMpSignature({
        secret: ctx.crypto.decrypt(store.mp_webhook_secret_enc), xSignature: req.headers["x-signature"] as string,
        xRequestId: req.headers["x-request-id"] as string, dataId: n.id ?? undefined,
      });
      if (!valid) return reply.code(401).send({ ok: false });
    }
    if (!n.id || (n.type && n.type !== "payment")) return reply.send({ ok: true, ignorado: true });
    try {
      const r = await confirmStorePayment(ctx, id, n.id);
      return reply.send({ ok: true, resultado: r });
    } catch (e) {
      await recordError(ctx, "webhook:loja", e, id);
      return reply.code(500).send({ ok: false });
    }
  });

  return app;
}
