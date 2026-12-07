import type { AppCtx } from "../ctx.js";
import { CENTRAL } from "../ctx.js";
import { BRAND } from "../brand.js";
import { esc, form, shell } from "./html.js";
import { brl, daysLeft, fmtDate, fmtDateTime, parseBRL, startOfDaySP, DAY_MS } from "../lib/format.js";
import { adminMetrics } from "../bot/central.js";
import { confirmPlatformPayment, extendStore, isStoreActive } from "../platform/platform.js";
import { planGroupPost } from "../store/promo.js";
import { ANTIBAN } from "../antiban.js";
import { applySettingsOverrides, EDITABLE_SETTINGS } from "../config.js";
import { healthSnapshot, centralInfo } from "../health.js";
import { logEvent } from "../activity.js";
import { hashPassword, ownerPasswordHash, verifyPassword, OWNER_MIN_PASSWORD } from "./owner-auth.js";
import { sha256 } from "../lib/crypto.js";
import type { Fields } from "./panel.js";

/** Painel do Dono da Plataforma (/dono). Todas as ações passam por runOwnerAction (CSRF checado no servidor). */
export const OWNER_SECTIONS: [string, string][] = [
  ["visao", "📊 Visão geral"],
  ["whatsapp", "📱 Número central"],
  ["grupos", "📣 Grupos"],
  ["lojistas", "🏪 Lojistas"],
  ["pagamentos", "💳 Assinaturas e pagamentos"],
  ["config", "⚙️ Configurações"],
  ["saude", "🩺 Saúde e logs"],
  ["seguranca", "🛡 Segurança"],
];

const f = (b: Fields, k: string) => (typeof b[k]?.value === "string" ? (b[k]!.value as string) : "").trim();
const F = (action: string, csrf: string, inner: string, opts: { inline?: boolean; confirm?: string } = {}) => form(action, csrf, inner, { ...opts, base: "/dono/acao" });

type R = (ctx: AppCtx, csrf: string, q: Record<string, string>, now: Date) => Promise<string>;

const waLabel = (s: { running: boolean; connected: boolean; waitingQr: boolean } | null) =>
  !s ? "⚪ não iniciado" : s.connected ? "🟢 conectado" : s.waitingQr ? "🟡 aguardando QR Code" : s.running ? "🔴 caiu (reconectando)" : "⚪ desconectado";

const RENDER: Record<string, R> = {
  async visao(ctx, _csrf, _q, now) {
    const m = await adminMetrics(ctx);
    const h = await healthSnapshot(ctx);
    const c = centralInfo(h);
    const soon = (await ctx.db.one<{ n: number }>("SELECT COUNT(*)::int n FROM stores WHERE blocked = false AND expires_at > $1 AND expires_at < $2", [now, new Date(now.getTime() + 3 * DAY_MS)]))!.n;
    return `${!h.db.ok ? `<div class="card warn">🗄 Banco com problema: ${esc(h.db.error)}</div>` : ""}
${!c?.connected ? `<div class="card warn">📱 Número central: ${waLabel(c)}. <a href="/dono?s=whatsapp">Conectar</a></div>` : ""}
${h.errors24h ? `<div class="card warn">⚠️ ${h.errors24h} erro(s) nas últimas 24 h. <a href="/dono?s=saude">Ver</a></div>` : ""}
<div class="grid">
 <div class="card stat"><small>Faturamento hoje</small><b>${brl(m.platToday.v)}</b><small>${m.platToday.n} pagamento(s)</small></div>
 <div class="card stat"><small>Este mês</small><b>${brl(m.platMonth.v)}</b><small>${m.platMonth.n} pagamento(s)</small></div>
 <div class="card stat"><small>Total</small><b>${brl(m.platTotal.v)}</b></div>
 <div class="card stat"><small>Lojas ativas</small><b>${m.active.n} / ${m.total.n}</b><small>${m.newStores.n} nova(s) hoje · ${soon} vencem em 3 dias</small></div>
 <div class="card stat"><small>Usuários no bot</small><b>${m.users.n}</b></div>
 <div class="card stat"><small>Vendas das lojas hoje</small><b>${brl(m.salesToday.v)}</b><small>${m.salesToday.n} venda(s) · total ${brl(m.salesTotal.v)}</small></div>
 <div class="card stat"><small>Fila de envio</small><b>${h.outbox.pendente}</b><small>${h.outbox.erro} com erro · ${h.outbox.atrasadas} atrasadas</small></div>
 <div class="card stat"><small>Atendimentos</small><b>${m.openHuman.n}</b><small>abertos · ${m.humanToday.n} hoje</small></div>
</div>`;
  },

  async whatsapp(ctx, csrf) {
    const h = await healthSnapshot(ctx);
    const c = centralInfo(h);
    const phone = (await ctx.db.one<{ v: string }>("SELECT v FROM settings WHERE k = 'central_phone'"))?.v ?? null;
    return `<div class="card"><p>Status: <b id="st">${waLabel(c)}</b>${phone ? ` · +${esc(phone)}` : ""}${c?.lastError ? `<br><span class="muted">Último erro: ${esc(c.lastError)}</span>` : ""}</p>
<p class="muted">⚠️ API <b>não oficial</b> (Baileys): use um <b>chip dedicado</b>, já ativo no WhatsApp Business há alguns dias. Nunca o seu número pessoal.</p>
<ol class="muted"><li>Clique em <b>Gerar QR Code</b>.</li><li>No celular do número central: WhatsApp → ⋮ → <b>Aparelhos conectados</b> → <b>Conectar um aparelho</b>.</li><li>Aponte a câmera para o QR abaixo (ele se renova sozinho).</li></ol>
<div class="row">${F("wa_conectar", csrf, `<button>📷 Gerar QR Code</button>`)}
${F("wa_reconectar", csrf, `<button class="ghost">🔁 Reconectar (sem novo QR)</button>`)}
${F("wa_desconectar", csrf, `<button class="danger">Desconectar número</button>`, { confirm: "Desconectar o número central? Será preciso escanear um novo QR." })}</div>
<div id="qr" style="margin-top:16px"></div></div>
${ctx.wa.qr ? `<script>
async function t(){try{const r=await fetch('/dono/whatsapp/qr.json',{cache:'no-store'});if(r.status===401){location.href='/dono/entrar';return}const j=await r.json();
document.getElementById('st').textContent=j.label;
document.getElementById('qr').innerHTML=j.qr?'<img alt="QR Code" style="background:#fff;padding:10px;border-radius:12px" width="280" src="'+j.qr+'">':'';
setTimeout(t,j.connected?15000:3000)}catch(e){setTimeout(t,5000)}}t();</script>` : '<p class="muted">WhatsApp desligado neste servidor.</p>'}`;
  },

  async grupos(ctx, csrf, _q, now) {
    const day = startOfDaySP(now);
    const gs = await ctx.db.query<any>(
      `SELECT g.*, (SELECT COUNT(*) FROM promo_posts p WHERE p.session = g.session AND p.group_jid = g.jid AND p.scheduled_for >= $2 AND p.scheduled_for < $3)::int AS hoje
       FROM wa_groups g WHERE g.session = $1 AND g.is_member = true ORDER BY g.subject`, [CENTRAL, day, new Date(day.getTime() + DAY_MS)]);
    return `<div class="card ok"><b>🛡 Antiban (fixo no servidor):</b> no máximo <b>${ANTIBAN.MAX_POSTS_PER_GROUP_PER_DAY} posts por grupo por dia</b> (o teste conta), intervalo aleatório de <b>3 a 8 min</b> entre grupos, só grupos em que o número já é membro. Posts automáticos às 09:00, 14:00 e 20:00 apenas nos grupos com propaganda ligada.</div>
<div class="card"><h2>Grupos do número central (${gs.length})</h2>
${gs.length ? `<table><tr><th>Grupo</th><th>Admin?</th><th>Posts hoje</th><th>Propaganda</th><th>Testar envio</th></tr>${gs.map((g) => `<tr><td>${esc(g.subject)}</td><td>${g.is_admin ? "✅" : "—"}</td><td>${g.hoje}/${ANTIBAN.MAX_POSTS_PER_GROUP_PER_DAY}</td>
<td>${g.promo_enabled ? "🟢 ligada" : "⚪ desligada"} ${F("grupo_promo", csrf, `<input type="hidden" name="jid" value="${esc(g.jid)}"><button class="ghost">${g.promo_enabled ? "Desligar" : "Ligar"}</button>`, { inline: true })}</td>
<td>${F("grupo_teste", csrf, `<input type="hidden" name="jid" value="${esc(g.jid)}"><input name="texto" placeholder="Mensagem de teste" maxlength="500" required> <button class="ghost">Enviar</button>`, { inline: true })}</td></tr>`).join("")}</table>`
      : '<p class="muted">Nenhum grupo. Adicione o número central a um grupo pelo celular e clique em Atualizar.</p>'}
${F("grupos_atualizar", csrf, `<button class="ghost">🔄 Atualizar lista</button>`)}</div>`;
  },

  async lojistas(ctx, csrf, q, now) {
    const params: unknown[] = [];
    let where = "true";
    if (q.busca) { params.push(`%${q.busca}%`); where = "(s.name ILIKE $1 OR s.id ILIKE $1 OR s.owner_phone ILIKE $1)"; }
    const ls = await ctx.db.query<any>(
      `SELECT s.id, s.name, s.owner_phone, s.expires_at, s.blocked, s.wa_status, s.wa_phone, s.created_at,
         (SELECT p.name FROM subscriptions sb LEFT JOIN plans p ON p.id = sb.plan_id WHERE sb.store_id = s.id AND sb.source = 'pix' ORDER BY sb.id DESC LIMIT 1) AS plano,
         (SELECT source FROM subscriptions sb WHERE sb.store_id = s.id ORDER BY sb.id DESC LIMIT 1) AS ultima
       FROM stores s WHERE ${where} ORDER BY s.created_at DESC LIMIT 200`, params);
    return `<form method="get" action="/dono" class="row"><input type="hidden" name="s" value="lojistas"><input name="busca" placeholder="Nome, ID ou telefone" value="${esc(q.busca ?? "")}"><button class="ghost">Buscar</button></form>
${ls.map((l) => {
  const active = isStoreActive(l, now);
  return `<div class="card"><div class="row"><div><b>${esc(l.name)}</b> <span class="pill">${esc(l.id)}</span><br>
<span class="muted">Dono +${esc(l.owner_phone)} · loja ${l.wa_phone ? "+" + esc(l.wa_phone) : "sem número"} (${esc(l.wa_status)}) · desde ${fmtDate(new Date(l.created_at))}</span><br>
${l.blocked ? "🚫 <b>Pausada pelo admin</b>" : active ? "✅ Ativa" : "⛔ Vencida"} · vence ${fmtDate(new Date(l.expires_at))} (${daysLeft(new Date(l.expires_at), now)} dias) · plano: ${esc(l.plano ?? (l.ultima === "teste" ? "teste grátis" : l.ultima ?? "—"))}</div></div>
<div class="row" style="margin-top:8px">
<div style="flex:0">${F("loja_pausar", csrf, `<input type="hidden" name="id" value="${esc(l.id)}"><button class="${l.blocked ? "" : "ghost"}">${l.blocked ? "▶️ Reativar" : "⏸ Pausar"}</button>`, { inline: true })}</div>
<div>${F("loja_estender", csrf, `<input type="hidden" name="id" value="${esc(l.id)}"><input name="dias" type="number" min="1" max="3650" placeholder="dias" required style="width:90px"> <button class="ghost">➕ Estender</button>`, { inline: true })}</div>
<div>${F("loja_excluir", csrf, `<input type="hidden" name="id" value="${esc(l.id)}"><input name="confirmar" placeholder="digite ${esc(l.id)}" required style="width:130px"> <button class="danger">🗑 Excluir</button>`, { inline: true, confirm: "Excluir a loja e TODOS os dados dela (produtos, vendas, clientes)? Não tem volta." })}</div>
</div></div>`;
}).join("") || '<p class="muted">Nenhuma loja.</p>'}`;
  },

  async pagamentos(ctx, csrf) {
    const os = await ctx.db.query<any>(
      `SELECT po.*, s.name AS store, p.name AS plan FROM platform_orders po LEFT JOIN stores s ON s.id = po.store_id LEFT JOIN plans p ON p.id = po.plan_id ORDER BY po.created_at DESC LIMIT 100`);
    const subs = await ctx.db.query<any>("SELECT sb.*, s.name AS store FROM subscriptions sb LEFT JOIN stores s ON s.id = sb.store_id ORDER BY sb.id DESC LIMIT 100");
    const label: Record<string, string> = { pix: "Plano (Pix)", teste: "Teste grátis", cupom: "Cupom de dias", indicacao: "Indicação", admin: "Admin" };
    return `<div class="card"><h2>💳 Pagamentos de plano (Pix da plataforma)</h2><table><tr><th>Quando</th><th>Loja</th><th>Plano</th><th>Valor</th><th>Status</th><th>Mercado Pago</th></tr>
${os.map((o) => `<tr><td>${fmtDateTime(new Date(o.created_at))}</td><td>${esc(o.store ?? o.store_id)}<br><span class="muted">+${esc(o.phone)}</span></td><td>${esc(o.plan ?? o.plan_id)}${o.coupon ? ` <span class="pill">${esc(o.coupon)}</span>` : ""}</td><td>${brl(o.amount_cents)}</td>
<td>${o.status === "pago" ? `✅ pago ${o.paid_at ? fmtDateTime(new Date(o.paid_at)) : ""}` : o.status === "pendente" ? "⏳ pendente" : esc(o.status)}</td>
<td>${o.pay_id ? `<span class="muted">#${esc(o.pay_id)}</span> ${F("pagamento_consultar", csrf, `<input type="hidden" name="id" value="${esc(o.id)}"><button class="ghost">Consultar status</button>`, { inline: true })}` : '<span class="muted">sem Pix</span>'}</td></tr>`).join("") || '<tr><td colspan="6" class="muted">Nenhum pagamento ainda.</td></tr>'}</table></div>
<div class="card"><h2>🧾 Assinaturas (dias liberados)</h2><table><tr><th>Quando</th><th>Loja</th><th>Origem</th><th>Dias</th><th>Valor</th></tr>
${subs.map((x) => `<tr><td>${fmtDateTime(new Date(x.created_at))}</td><td>${esc(x.store ?? x.store_id)}</td><td>${esc(label[x.source] ?? x.source)}</td><td>+${x.days}</td><td>${brl(x.amount_cents)}</td></tr>`).join("") || '<tr><td colspan="5" class="muted">Nada ainda.</td></tr>'}</table></div>`;
  },

  async config(ctx, csrf) {
    const plans = await ctx.db.query<any>("SELECT * FROM plans ORDER BY sort, id");
    const c = ctx.config;
    return `<div class="card"><h2>💎 Planos</h2><p class="muted">Mudanças valem para os próximos Pix. O menu do bot mostra "a partir de" com o preço do plano de 30 dias.</p>
${plans.map((p) => F("plano_salvar", csrf, `<input type="hidden" name="id" value="${p.id}"><div class="row">
<div><label>Nome</label><input name="nome" value="${esc(p.name)}" maxlength="30" required></div>
<div><label>Dias</label><input name="dias" type="number" min="1" max="3650" value="${p.days}" required></div>
<div><label>Preço</label><input name="preco" value="${(p.price_cents / 100).toFixed(2).replace(".", ",")}" required></div>
<div><label>Selo (opcional)</label><input name="selo" value="${esc(p.label ?? "")}" maxlength="20"></div>
<div><label><input type="checkbox" name="ativo" ${p.active ? "checked" : ""}> Visível</label></div>
<div style="flex:0"><button>Salvar</button></div></div>`)).join("<hr style='border-color:#ffffff10'>")}</div>
<div class="card"><h2>⚙️ Plataforma</h2>${F("config_salvar", csrf, `<div class="row">
<div><label>Dias de teste grátis (0 = sem teste)</label><input name="teste" type="number" min="0" max="30" value="${c.trialDays}"></div>
<div><label>Bônus por indicação (dias)</label><input name="bonus" type="number" min="0" max="365" value="${c.referralBonusDays}"></div></div>
<label>Texto de suporte (opção 6 do menu)</label><textarea name="suporte" maxlength="600">${esc(c.supportText)}</textarea>
<label>Apresentação do menu principal (vazio = texto padrão)</label><textarea name="intro" maxlength="1200" placeholder="Sua loja no WhatsApp vendendo sozinha 24 horas por dia…">${esc(c.menuIntro)}</textarea>
<br><button>Salvar configurações</button>`)}</div>`;
  },

  async saude(ctx, csrf) {
    const h = await healthSnapshot(ctx);
    const names = new Map((await ctx.db.query<{ id: string; name: string }>("SELECT id, name FROM stores").catch(() => [])).map((s) => [s.id, s.name]));
    const errs = await ctx.db.query<any>("SELECT * FROM error_log ORDER BY id DESC LIMIT 100").catch(() => []);
    const failed = await ctx.db.query<any>("SELECT id, session, jid, kind, attempts, last_error, created_at FROM outbox WHERE status = 'erro' ORDER BY id DESC LIMIT 50").catch(() => []);
    const ev = await ctx.db.query<any>("SELECT * FROM events ORDER BY id DESC LIMIT 50").catch(() => []);
    return `<div class="grid">
<div class="card stat ${h.db.ok ? "ok" : "warn"}"><small>Banco de dados</small><b>${h.db.ok ? "🟢 ok" : "🔴 fora"}</b><small>${h.db.ok ? `${h.db.latencyMs} ms` : esc(h.db.error)}</small></div>
<div class="card stat"><small>Fila de envio</small><b>${h.outbox.pendente} pendente(s)</b><small>${h.outbox.enviando} enviando · ${h.outbox.erro} erro · ${h.outbox.atrasadas} atrasada(s)${h.outbox.maisAntigaMin !== null ? ` · mais antiga ${h.outbox.maisAntigaMin} min` : ""}</small></div>
<div class="card stat"><small>Erros (24 h)</small><b>${h.errors24h}</b></div>
<div class="card stat"><small>Processo</small><b>${Math.round(process.uptime() / 60)} min</b><small>no ar · memória ${Math.round(process.memoryUsage().rss / 1048576)} MB</small></div></div>
<div class="card"><h2>📱 Sessões do WhatsApp</h2><table><tr><th>Sessão</th><th>Status</th><th>Tentativas</th><th>Fora desde</th><th>Último erro</th></tr>
${h.sessions.map((s) => `<tr><td>${s.session === CENTRAL ? "<b>CENTRAL</b>" : esc(names.get(s.session) ?? s.session)}</td><td>${waLabel(s)}</td><td>${s.retries}</td><td>${s.downSince ? fmtDateTime(new Date(s.downSince)) : "—"}</td><td class="muted">${esc(s.lastError ?? "")}</td></tr>`).join("") || '<tr><td colspan="5" class="muted">Nenhuma sessão iniciada.</td></tr>'}</table></div>
<div class="card"><h2>📤 Mensagens que falharam</h2><table><tr><th>Quando</th><th>Sessão</th><th>Para</th><th>Erro</th><th></th></tr>
${failed.map((o: any) => `<tr><td>${fmtDateTime(new Date(o.created_at))}</td><td>${esc(o.session === CENTRAL ? "CENTRAL" : names.get(o.session) ?? o.session)}</td><td>${esc(String(o.jid).split("@")[0])} <span class="muted">(${esc(o.kind)}, ${o.attempts}x)</span></td><td class="muted">${esc(o.last_error ?? "")}</td>
<td>${F("outbox_reenviar", csrf, `<input type="hidden" name="id" value="${o.id}"><button class="ghost">Reenviar</button>`, { inline: true })}</td></tr>`).join("") || '<tr><td colspan="5" class="muted">Nenhuma. 👍</td></tr>'}</table></div>
<div class="card"><h2>🧯 Erros recentes</h2>${errs.length ? F("erros_limpar", csrf, `<button class="ghost">Limpar lista</button>`, { confirm: "Apagar a lista de erros?" }) : ""}
<table><tr><th>Quando</th><th>Origem</th><th>Sessão</th><th>Mensagem</th></tr>
${errs.map((e: any) => `<tr><td>${fmtDateTime(new Date(e.created_at))}</td><td>${esc(e.source)}</td><td>${esc(e.session ? (e.session === CENTRAL ? "CENTRAL" : names.get(e.session) ?? e.session) : "")}</td><td><details><summary>${esc(e.message)}</summary><pre style="white-space:pre-wrap;font-size:12px">${esc(e.stack ?? "")}</pre></details></td></tr>`).join("") || '<tr><td colspan="4" class="muted">Nenhum erro registrado. 👍</td></tr>'}</table></div>
<div class="card"><h2>📜 Eventos recentes</h2><table><tr><th>Quando</th><th>Tipo</th><th>Loja</th><th>Detalhe</th></tr>
${ev.map((e: any) => `<tr><td>${fmtDateTime(new Date(e.created_at))}</td><td>${esc(e.kind)}</td><td>${esc(e.store_id ? names.get(e.store_id) ?? e.store_id : "")}</td><td class="muted">${esc(e.data?.text ?? e.data?.msg ?? JSON.stringify(e.data ?? {}))}</td></tr>`).join("") || '<tr><td colspan="4" class="muted">Nada ainda.</td></tr>'}</table></div>`;
  },

  async seguranca(ctx, csrf, _q, now) {
    const n = (await ctx.db.one<{ n: number }>("SELECT COUNT(*)::int n FROM owner_sessions WHERE expires_at > $1", [now]))!.n;
    return `<div class="card"><h2>🔑 Trocar senha</h2>${F("senha_trocar", csrf, `<div class="row"><div><label>Senha atual</label><input type="password" name="atual" required autocomplete="current-password"></div>
<div><label>Nova senha (mín. ${OWNER_MIN_PASSWORD})</label><input type="password" name="nova" required minlength="${OWNER_MIN_PASSWORD}" autocomplete="new-password"></div>
<div><label>Repita</label><input type="password" name="nova2" required minlength="${OWNER_MIN_PASSWORD}" autocomplete="new-password"></div></div><br><button>Trocar senha</button>`)}
<p class="muted">Esqueceu? Gere um novo link pela rota de operações (veja o README). Trocar a senha encerra todas as outras sessões.</p></div>
<div class="card"><h2>💻 Sessões abertas: ${n}</h2>${F("sessoes_encerrar", csrf, `<button class="ghost">Encerrar todas as outras sessões</button>`)}</div>`;
  },
};

export async function renderOwner(ctx: AppCtx, csrf: string, section: string, q: Record<string, string>, flash: string | null, error: boolean): Promise<string> {
  const sec = RENDER[section] ? section : "visao";
  const title = Object.fromEntries(OWNER_SECTIONS)[sec];
  const body = await RENDER[sec](ctx, csrf, q, ctx.clock.now());
  return shell({
    title: `${title} · Painel do Dono`, heading: BRAND.name, sub: "Painel do Dono", nav: OWNER_SECTIONS.map(([k, l]) => [k, l, `/dono?s=${k}`]),
    active: sec, body, flash, error, logoutHref: "/dono/sair",
  });
}

type Result = { section: string; flash: string; error?: boolean };
const ok = (section: string, flash: string): Result => ({ section, flash });
const bad = (section: string, flash: string): Result => ({ section, flash, error: true });

/** Apaga uma loja e tudo que é dela (ordem respeita as chaves estrangeiras). */
export async function deleteStore(ctx: AppCtx, id: string) {
  await ctx.wa.logout?.(id).catch(() => {});
  await ctx.db.tx(async (db) => {
    await db.query("DELETE FROM deliveries WHERE order_id IN (SELECT id FROM orders WHERE store_id = $1)", [id]);
    await db.query("DELETE FROM group_access WHERE store_id = $1", [id]);
    await db.query("DELETE FROM stock_items WHERE store_id = $1", [id]);
    await db.query("DELETE FROM orders WHERE store_id = $1", [id]);
    await db.query("DELETE FROM platform_orders WHERE store_id = $1", [id]);
    await db.query("DELETE FROM subscriptions WHERE store_id = $1", [id]);
    for (const t of ["wa_groups", "wa_auth", "conversations", "outbox", "promo_posts", "notices"]) await db.query(`DELETE FROM ${t} WHERE session = $1`, [id]);
    await db.query("DELETE FROM events WHERE store_id = $1", [id]);
    await db.query("DELETE FROM error_log WHERE session = $1", [id]);
    await db.query("DELETE FROM stores WHERE id = $1", [id]);
  });
}

export async function runOwnerAction(ctx: AppCtx, sidHash: string, action: string, b: Fields, ip: string): Promise<Result> {
  const now = ctx.clock.now();
  const db = ctx.db;
  const audit = (text: string, storeId: string | null = null) => logEvent(db, now, storeId, "moderacao", { text: `[painel] ${text}`, ip });
  switch (action) {
    case "wa_conectar":
      if (!ctx.wa.start) return bad("whatsapp", "WhatsApp desligado neste servidor.");
      if (ctx.wa.get(CENTRAL)?.connected) return ok("whatsapp", "O número central já está conectado.");
      await ctx.wa.start(CENTRAL);
      return ok("whatsapp", "Gerando QR Code… aguarde alguns segundos.");
    case "wa_reconectar":
      if (!ctx.wa.restart) return bad("whatsapp", "WhatsApp desligado neste servidor.");
      await ctx.wa.restart(CENTRAL);
      await audit("reconectou o número central");
      return ok("whatsapp", "Reconectando… se a sessão foi encerrada no celular, gere um novo QR Code.");
    case "wa_desconectar":
      if (!ctx.wa.logout) return bad("whatsapp", "WhatsApp desligado neste servidor.");
      await ctx.wa.logout(CENTRAL);
      await audit("desconectou o número central");
      return ok("whatsapp", "Número central desconectado. Gere um novo QR Code para conectar outro.");
    case "grupos_atualizar":
      if (!ctx.wa.get(CENTRAL)?.connected) return bad("grupos", "O número central não está conectado agora.");
      await ctx.wa.refreshGroups?.(CENTRAL);
      return ok("grupos", "Lista de grupos atualizada.");
    case "grupo_promo": {
      const r = await db.query<{ promo_enabled: boolean; subject: string }>("UPDATE wa_groups SET promo_enabled = NOT promo_enabled WHERE session = $1 AND jid = $2 RETURNING promo_enabled, subject", [CENTRAL, f(b, "jid")]);
      if (!r.length) return bad("grupos", "Grupo não encontrado.");
      await audit(`${r[0].promo_enabled ? "ligou" : "desligou"} propaganda em ${r[0].subject}`);
      return ok("grupos", `Propaganda ${r[0].promo_enabled ? "ligada" : "desligada"} em ${r[0].subject}.`);
    }
    case "grupo_teste": {
      const texto = f(b, "texto");
      if (!texto) return bad("grupos", "Escreva a mensagem de teste.");
      const r = await planGroupPost(ctx, { session: CENTRAL, groupJid: f(b, "jid"), kind: "teste", slotKey: `teste:${now.toISOString()}:${Math.round(ctx.random() * 1e6)}`, payload: { text: texto.slice(0, 500) } });
      if (!r.ok) return bad("grupos", r.reason === "limite_diario" ? `Limite antiban: esse grupo já tem ${ANTIBAN.MAX_POSTS_PER_GROUP_PER_DAY} posts hoje.` : r.reason === "nao_membro" ? "O número central não é membro desse grupo." : "Envio duplicado.");
      const mins = Math.max(0, Math.round((r.scheduledFor.getTime() - now.getTime()) / 60_000));
      return ok("grupos", mins ? `Teste na fila: sai às ${fmtDateTime(r.scheduledFor)} (intervalo antiban de ${mins} min).` : "Teste na fila: sai em instantes.");
    }
    case "loja_pausar": {
      const r = await db.query<{ blocked: boolean; name: string }>("UPDATE stores SET blocked = NOT blocked WHERE id = $1 RETURNING blocked, name", [f(b, "id")]);
      if (!r.length) return bad("lojistas", "Loja não encontrada.");
      await audit(`${r[0].blocked ? "pausou" : "reativou"} a loja ${f(b, "id")}`, f(b, "id"));
      return ok("lojistas", `Loja ${r[0].name} ${r[0].blocked ? "pausada: o bot dela para de vender até você reativar" : "reativada"}.`);
    }
    case "loja_estender": {
      const id = f(b, "id");
      const dias = Math.floor(Number(f(b, "dias")));
      if (!(dias >= 1 && dias <= 3650)) return bad("lojistas", "Informe de 1 a 3650 dias.");
      const s = await db.one<{ owner_phone: string }>("SELECT owner_phone FROM stores WHERE id = $1", [id]);
      if (!s) return bad("lojistas", "Loja não encontrada.");
      const exp = await db.tx(async (t) => {
        const e = await extendStore(t, id, dias, now);
        await t.query("INSERT INTO subscriptions (store_id, phone, days, amount_cents, source, created_at) VALUES ($1,$2,$3,0,'admin',$4)", [id, s.owner_phone, dias, now]);
        return e;
      });
      await audit(`estendeu ${id} em ${dias} dias`, id);
      return ok("lojistas", `Loja ${id} liberada até ${fmtDate(exp)}.`);
    }
    case "loja_excluir": {
      const id = f(b, "id");
      if (f(b, "confirmar") !== id) return bad("lojistas", "Para excluir, digite exatamente o ID da loja.");
      if (!(await db.one("SELECT 1 FROM stores WHERE id = $1", [id]))) return bad("lojistas", "Loja não encontrada.");
      await deleteStore(ctx, id);
      await audit(`excluiu a loja ${id}`);
      return ok("lojistas", `Loja ${id} excluída.`);
    }
    case "pagamento_consultar": {
      const o = await db.one<{ pay_id: string | null; status: string }>("SELECT pay_id, status FROM platform_orders WHERE id = $1", [f(b, "id")]);
      if (!o?.pay_id) return bad("pagamentos", "Pagamento não encontrado.");
      try {
        const p = await ctx.mp.getPayment(ctx.config.platformMpAccessToken, o.pay_id);
        let extra = "";
        if (p.status === "approved" && o.status !== "pago") {
          const r = await confirmPlatformPayment(ctx, o.pay_id);
          extra = r === "confirmado" ? " Dias liberados agora." : r === "valor_incorreto" ? " ⚠️ Valor/referência não conferem: não liberado." : "";
        }
        return ok("pagamentos", `Mercado Pago #${o.pay_id}: ${p.status} · ${brl(p.transactionAmountCents)}.${extra}`);
      } catch (e) {
        return bad("pagamentos", `Não consegui consultar o Mercado Pago: ${String(e instanceof Error ? e.message : e).slice(0, 120)}`);
      }
    }
    case "plano_salvar": {
      const id = Number(f(b, "id"));
      const nome = f(b, "nome");
      const dias = Math.floor(Number(f(b, "dias")));
      const preco = parseBRL(f(b, "preco"));
      if (!nome || nome.length > 30) return bad("config", "Nome do plano inválido.");
      if (!(dias >= 1 && dias <= 3650)) return bad("config", "Dias inválidos.");
      if (!preco) return bad("config", "Preço inválido.");
      const r = await db.query("UPDATE plans SET name = $2, days = $3, price_cents = $4, label = $5, active = $6 WHERE id = $1 RETURNING id",
        [id, nome, dias, preco, f(b, "selo") || null, !!b.ativo?.value]);
      if (!r.length) return bad("config", "Plano não encontrado.");
      await audit(`plano ${id}: ${nome} ${dias}d ${brl(preco)}`);
      return ok("config", `Plano ${nome} salvo.`);
    }
    case "config_salvar": {
      const teste = Math.floor(Number(f(b, "teste")));
      const bonus = Math.floor(Number(f(b, "bonus")));
      if (!(teste >= 0 && teste <= 30)) return bad("config", "Dias de teste: de 0 a 30.");
      if (!(bonus >= 0 && bonus <= 365)) return bad("config", "Bônus de indicação: de 0 a 365 dias.");
      const suporte = f(b, "suporte").slice(0, 600);
      if (!suporte) return bad("config", "O texto de suporte não pode ficar vazio.");
      const vals: [string, string][] = [[EDITABLE_SETTINGS.trialDays, String(teste)], [EDITABLE_SETTINGS.referralBonusDays, String(bonus)],
        [EDITABLE_SETTINGS.supportText, suporte], [EDITABLE_SETTINGS.menuIntro, f(b, "intro").slice(0, 1200)]];
      for (const [k, v] of vals) await db.query("INSERT INTO settings (k, v) VALUES ($1,$2) ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v", [k, v]);
      await applySettingsOverrides(ctx);
      await audit("salvou configurações da plataforma");
      return ok("config", "Configurações salvas e aplicadas.");
    }
    case "outbox_reenviar": {
      const r = await db.query("UPDATE outbox SET status = 'pendente', attempts = 0, not_before = $2, last_error = NULL WHERE id = $1 AND status = 'erro' RETURNING id", [Number(f(b, "id")), now]);
      return r.length ? ok("saude", "Mensagem de volta na fila.") : bad("saude", "Mensagem não encontrada (ou já reenviada).");
    }
    case "erros_limpar":
      await db.query("DELETE FROM error_log");
      return ok("saude", "Lista de erros limpa.");
    case "senha_trocar": {
      const stored = await ownerPasswordHash(ctx);
      if (!stored || !(await verifyPassword(f(b, "atual"), stored))) return bad("seguranca", "Senha atual incorreta.");
      const nova = f(b, "nova");
      if (nova.length < OWNER_MIN_PASSWORD) return bad("seguranca", `A nova senha precisa ter pelo menos ${OWNER_MIN_PASSWORD} caracteres.`);
      if (nova !== f(b, "nova2")) return bad("seguranca", "As senhas não conferem.");
      await db.query("UPDATE settings SET v = $1 WHERE k = 'owner_password'", [await hashPassword(nova)]);
      await db.query("DELETE FROM owner_sessions WHERE sid_hash <> $1", [sidHash]);
      await audit("trocou a senha do painel");
      return ok("seguranca", "Senha trocada. As outras sessões foram encerradas.");
    }
    case "sessoes_encerrar":
      await db.query("DELETE FROM owner_sessions WHERE sid_hash <> $1", [sidHash]);
      return ok("seguranca", "Outras sessões encerradas.");
    default:
      return bad("visao", "Ação desconhecida.");
  }
}

export { sha256 };
