import type { AppCtx } from "../ctx.js";
import { BRAND } from "../brand.js";
import { esc, form, layout } from "./html.js";
import { getStore, isStoreActive, type StoreRow } from "../platform/platform.js";
import { addStock, listProducts, stockLabel } from "../store/catalog.js";
import { approveManualOrder, orderCode } from "../store/orders.js";
import { brl, daysLeft, DAY_MS, fmtDate, fmtDateTime, parseBRL, startOfDaySP } from "../lib/format.js";
import { TYPE_LABEL, waStatusLabel } from "../bot/texts.js";
import { ANTIBAN, validateScheduleTimes } from "../antiban.js";
import { logActivity } from "../activity.js";
import { sendText } from "../outbox.js";
import { setHuman } from "../bot/conversation.js";
import { centralLink } from "../store/promo.js";
import QRCode from "qrcode";
import { confirmPlatformPayment, createPlanOrder, listPlans, type ConfirmResult } from "../platform/platform.js";
import { CENTRAL } from "../ctx.js";

export type Fields = Record<string, { value?: any; filename?: string; mimetype?: string } | undefined>;
const f = (b: Fields, k: string) => (typeof b[k]?.value === "string" ? (b[k]!.value as string) : "").trim();
const file = (b: Fields, k: string) => {
  const x = b[k];
  return x && Buffer.isBuffer(x.value) && x.value.length > 0 ? { data: x.value as Buffer, name: x.filename || "arquivo", mime: x.mimetype || "application/octet-stream" } : null;
};
const MAX_FILE = 15 * 1024 * 1024;

// ───────────────────────── Seções ─────────────────────────

export async function renderSection(ctx: AppCtx, storeId: string, csrf: string, section: string, q: Record<string, string>, flash?: string | null, error?: boolean): Promise<string> {
  const store = (await getStore(ctx.db, storeId))!;
  const now = ctx.clock.now();
  const title = Object.fromEntries((await import("./html.js")).SECTIONS)[section] ?? "📊 Visão geral";
  const sec = title === "📊 Visão geral" && section !== "visao" ? "visao" : section;
  const body = await (RENDER[sec] ?? RENDER.visao)(ctx, store, csrf, q, now);
  return layout({ storeName: store.name, section: sec, title, body, flash, error });
}

type R = (ctx: AppCtx, s: StoreRow, csrf: string, q: Record<string, string>, now: Date) => Promise<string>;

const RENDER: Record<string, R> = {
  async visao(ctx, s, _csrf, _q, now) {
    const day = startOfDaySP(now);
    const one = async (sql: string, p: unknown[]) => (await ctx.db.one<any>(sql, p))!;
    const paid = "status IN ('entregue','sem_estoque')";
    const [today, d30, total, clients, pend, rating, top, daily] = await Promise.all([
      one(`SELECT COUNT(*)::int n, COALESCE(SUM(total_cents),0)::int v FROM orders WHERE store_id=$1 AND ${paid} AND delivered_at >= $2`, [s.id, day]),
      one(`SELECT COALESCE(SUM(total_cents),0)::int v FROM orders WHERE store_id=$1 AND ${paid} AND delivered_at >= $2`, [s.id, new Date(now.getTime() - 30 * DAY_MS)]),
      one(`SELECT COUNT(*)::int n, COALESCE(SUM(total_cents),0)::int v FROM orders WHERE store_id=$1 AND ${paid}`, [s.id]),
      one("SELECT COUNT(*)::int n FROM customers WHERE store_id=$1", [s.id]),
      one("SELECT COUNT(*)::int n FROM orders WHERE store_id=$1 AND status='pendente' AND expires_at > $2", [s.id, now]),
      one("SELECT COUNT(*)::int n, AVG(stars)::float a FROM store_reviews WHERE store_id=$1", [s.id]),
      ctx.db.query<{ product_name: string; n: number; v: number }>(`SELECT product_name, SUM(qty)::int n, SUM(total_cents)::int v FROM orders WHERE store_id=$1 AND ${paid} GROUP BY product_name ORDER BY n DESC LIMIT 5`, [s.id]),
      ctx.db.query<{ d: string; v: number }>(`SELECT to_char(delivered_at AT TIME ZONE 'America/Sao_Paulo','DD/MM') d, SUM(total_cents)::int v FROM orders WHERE store_id=$1 AND ${paid} AND delivered_at >= $2 GROUP BY 1 ORDER BY MIN(delivered_at)`, [s.id, new Date(now.getTime() - 30 * DAY_MS)]),
    ]);
    const noPix = !s.mp_token_enc && !s.pix_key;
    const max = Math.max(1, ...daily.map((x) => x.v));
    const link = s.wa_phone ? `https://wa.me/${s.wa_phone}?text=oi` : null;
    return `
${noPix ? `<div class="card warn">💳 Nenhum Pix ligado: seus clientes ainda não conseguem pagar. Conecte o Mercado Pago ou cadastre sua chave Pix em <a href="/painel?s=config">⚙️ Configurações</a>.</div>` : ""}
${s.wa_status !== "conectado" ? `<div class="card warn">📱 Número da loja: ${waStatusLabel(s.wa_status)}. <a href="/painel?s=whatsapp">Conectar pelo QR Code</a></div>` : ""}
<div class="grid">
 <div class="card stat"><small>Vendas hoje</small><b>${brl(today.v)}</b><small>${today.n} pedidos</small></div>
 <div class="card stat"><small>Últimos 30 dias</small><b>${brl(d30.v)}</b></div>
 <div class="card stat"><small>Total vendido</small><b>${brl(total.v)}</b><small>ticket médio ${brl(total.n ? Math.round(total.v / total.n) : 0)}</small></div>
 <div class="card stat"><small>Clientes</small><b>${clients.n}</b><small>${pend.n} Pix aguardando</small></div>
 <div class="card stat"><small>Nota da loja</small><b>${rating.a ? Number(rating.a).toFixed(1) + " ⭐" : "—"}</b><small>${rating.n} avaliações</small></div>
 <div class="card stat"><small>Assinatura</small><b>${isStoreActive(s, now) ? "até " + fmtDate(new Date(s.expires_at)) : "⛔ vencida"}</b><small>${daysLeft(new Date(s.expires_at), now)} dias · <a href="/painel?s=plano">renovar com Pix</a></small></div>
</div>
<div class="card"><h2>Vendas por dia (30 dias)</h2>${daily.length ? `<div style="display:flex;gap:4px;align-items:end;height:120px">${daily.map((x) => `<div title="${esc(x.d)} · ${brl(x.v)}" style="flex:1;background:var(--brand-gradient);border-radius:4px 4px 0 0;height:${Math.max(4, Math.round(x.v / max * 110))}px"></div>`).join("")}</div>` : `<p class="muted">Sem vendas ainda.</p>`}</div>
<div class="card"><h2>🏆 Mais vendidos</h2>${top.length ? `<table><tr><th>Produto</th><th>Qtd</th><th>Total</th></tr>${top.map((t) => `<tr><td>${esc(t.product_name)}</td><td>${t.n}</td><td>${brl(t.v)}</td></tr>`).join("")}</table>` : `<p class="muted">Sem vendas ainda.</p>`}</div>
<div class="card">${link ? `🛒 Link da loja: <a href="${link}" target="_blank">${link}</a>` : "🛒 Conecte o número para ganhar o link da loja."}</div>`;
  },

  async whatsapp(ctx, s, csrf) {
    const running = ctx.wa.qr !== undefined;
    return `<div class="card">
<p>Status: <b>${waStatusLabel(s.wa_status)}</b>${s.wa_phone ? ` · +${esc(s.wa_phone)}` : ""}</p>
<p class="muted">⚠️ A conexão usa uma API <b>não oficial</b> do WhatsApp (Baileys). Existe risco de banimento do número: use um <b>chip dedicado só para a loja</b>, nunca o seu número pessoal. O bot só responde quem falou primeiro e respeita limites de envio.</p>
<ol class="muted"><li>Clique em <b>Gerar QR Code</b>.</li><li>No celular da loja: WhatsApp → ⋮ → <b>Aparelhos conectados</b> → <b>Conectar um aparelho</b>.</li><li>Aponte a câmera para o QR abaixo. Ele se renova sozinho.</li></ol>
<div class="row">${form("wa_conectar", csrf, `<button>📷 Gerar QR Code</button>`)}
${form("wa_reconectar", csrf, `<button class="ghost">🔁 Reconectar (sem novo QR)</button>`)}
${form("grupos_atualizar", csrf, `<button class="ghost">🔄 Atualizar lista de grupos</button>`)}
${form("wa_desconectar", csrf, `<button class="danger">Desconectar número</button>`, { confirm: "Desconectar o número da loja?" })}</div>
<div id="qr" style="margin-top:16px"></div></div>
${running ? `<script>
async function t(){try{const r=await fetch('/painel/whatsapp/qr.json',{cache:'no-store'});const j=await r.json();
document.getElementById('qr').innerHTML=j.qr?'<img style="background:#fff;padding:10px;border-radius:12px" width="280" src="'+j.qr+'">':'<p>'+j.label+'</p>';
if(j.status!=='conectado')setTimeout(t,3000)}catch(e){setTimeout(t,5000)}}t();</script>` : ""}`;
  },

  async produtos(ctx, s, csrf, q) {
    const ps = await listProducts(ctx.db, s.id, { search: q.busca || undefined });
    const cats = await ctx.db.query<{ id: number; name: string }>("SELECT id, name FROM categories WHERE store_id = $1 ORDER BY sort, name", [s.id]);
    const groups = await ctx.db.query<{ jid: string; subject: string; is_admin: boolean }>("SELECT jid, subject, is_admin FROM wa_groups WHERE session = $1 AND is_member = true ORDER BY subject", [s.id]);
    const catOpts = (sel: number | null) => `<option value="">Sem categoria</option>` + cats.map((c) => `<option value="${c.id}" ${sel === c.id ? "selected" : ""}>${esc(c.name)}</option>`).join("");
    const typeOpts = Object.entries(TYPE_LABEL).map(([k, l]) => `<option value="${k}">${l}</option>`).join("");
    const groupOpts = `<option value="">— escolha o grupo —</option>` + groups.map((g) => `<option value="${esc(g.jid)}">${esc(g.subject)}${g.is_admin ? "" : " (⚠️ número não é admin)"}</option>`).join("");
    return `
<form method="get" action="/painel" class="row"><input type="hidden" name="s" value="produtos"><input name="busca" placeholder="Buscar produto" value="${esc(q.busca ?? "")}"><button class="ghost">Buscar</button></form>
<div class="card"><h2>➕ Novo produto</h2>${form("produto_criar", csrf, `
<div class="row"><div><label>Nome</label><input name="nome" required maxlength="80"></div><div><label>Preço</label><input name="preco" placeholder="ex: 9,90" required></div>
<div><label>Tipo</label><select name="tipo">${typeOpts}</select></div><div><label>Categoria</label><select name="categoria">${catOpts(null)}</select></div></div>
<label>Descrição (opcional)</label><textarea name="descricao" maxlength="1000"></textarea>
<label>Link ou texto (só para 🔗 Link ou 📝 Texto fixo)</label><textarea name="conteudo" maxlength="4000"></textarea>
<div class="row"><div><label>Grupo (só para 👥 Acesso a grupo)</label><select name="grupo">${groupOpts}</select></div><div><label>Validade do acesso em dias (vazio = vitalício)</label><input name="dias" type="number" min="1" max="3650"></div></div>
<div class="row"><div><label>Foto (opcional)</label><input type="file" name="foto" accept="image/*"></div><div><label>Arquivo (só para 📎 Arquivo, até 15 MB)</label><input type="file" name="arquivo"></div></div>
<p class="muted">📦 Estoque: depois de criar, cole a lista de itens (um por linha) no produto. 👥 Grupo: o número da loja precisa ser <b>admin</b> do grupo para adicionar o comprador; se a privacidade do cliente bloquear, o bot manda o link de convite no privado.</p>
<button>Criar produto</button>`, { multipart: true })}</div>
${ps.length ? ps.map((p) => `<div class="card"><div class="row"><div><b>${esc(p.name)}</b> · ${brl(p.price_cents)} <span class="pill">${TYPE_LABEL[p.type]}</span> ${p.active ? "" : '<span class="pill">pausado</span>'}<br><span class="muted">${stockLabel(p)}${p.type === "grupo" ? ` · ${p.access_days ? p.access_days + " dias" : "vitalício"}` : ""}</span></div>
<div style="flex:0">${form("produto_toggle", csrf, `<input type="hidden" name="id" value="${p.id}"><button class="ghost">${p.active ? "Pausar" : "Ativar"}</button>`, { inline: true })}</div>
<div style="flex:0">${form("produto_excluir", csrf, `<input type="hidden" name="id" value="${p.id}"><button class="danger">Excluir</button>`, { inline: true, confirm: "Excluir este produto?" })}</div></div>
<details><summary class="muted">Editar</summary>${form("produto_editar", csrf, `<input type="hidden" name="id" value="${p.id}">
<div class="row"><div><label>Nome</label><input name="nome" value="${esc(p.name)}" maxlength="80"></div><div><label>Preço</label><input name="preco" value="${(p.price_cents / 100).toFixed(2).replace(".", ",")}"></div><div><label>Categoria</label><select name="categoria">${catOpts(p.category_id)}</select></div><div><label>Máx. por pedido</label><input name="max" type="number" min="1" max="100" value="${p.max_per_order}"></div></div>
<label>Descrição</label><textarea name="descricao">${esc(p.description ?? "")}</textarea>
${p.type === "link" || p.type === "texto" ? `<label>Novo link/texto (deixe vazio para manter; o atual não é exibido)</label><textarea name="conteudo"></textarea>` : ""}
${p.type === "grupo" ? `<div class="row"><div><label>Grupo</label><select name="grupo">${groupOpts.replace(`value="${esc(p.group_jid ?? "")}"`, `value="${esc(p.group_jid ?? "")}" selected`)}</select></div><div><label>Validade (dias)</label><input name="dias" type="number" value="${p.access_days ?? ""}"></div></div>` : ""}
<div class="row"><div><label>Nova foto</label><input type="file" name="foto" accept="image/*"></div>${p.type === "arquivo" ? `<div><label>Novo arquivo ${p.has_file ? "(atual: " + esc(p.file_name) + ")" : ""}</label><input type="file" name="arquivo"></div>` : ""}</div>
<button>Salvar</button>`, { multipart: true })}</details>
${p.type === "estoque" ? `<details><summary class="muted">📦 Adicionar estoque</summary>${form("estoque_add", csrf, `<input type="hidden" name="id" value="${p.id}"><label>Um item por linha (conta, código, link…)</label><textarea name="lista"></textarea><label>ou envie um .txt</label><input type="file" name="arquivo" accept=".txt,text/plain"><br><br><button>Adicionar ao estoque</button>`, { multipart: true })}</details>` : ""}
</div>`).join("") : `<p class="muted">Nenhum produto ainda.</p>`}`;
  },

  async vendas(ctx, s, csrf, q, now) {
    const pend = q.f === "pix";
    const params: unknown[] = [s.id];
    let where = pend ? "status = 'pendente'" : "status IN ('entregue','sem_estoque')";
    if (q.busca) { params.push(`%${q.busca}%`); where += ` AND (product_name ILIKE $2 OR customer_jid ILIKE $2)`; }
    const os = await ctx.db.query<any>(`SELECT * FROM orders WHERE store_id = $1 AND ${where} ORDER BY created_at DESC LIMIT 200`, params);
    return `<p><a href="/painel?s=vendas">Vendas entregues</a> · <a href="/painel?s=vendas&f=pix">Pix aguardando</a> · <a href="/painel/vendas.csv">⬇️ Baixar planilha</a></p>
<form method="get" action="/painel" class="row"><input type="hidden" name="s" value="vendas">${pend ? '<input type="hidden" name="f" value="pix">' : ""}<input name="busca" placeholder="Buscar cliente ou produto" value="${esc(q.busca ?? "")}"><button class="ghost">Buscar</button></form>
<div class="card"><table><tr><th>Quando</th><th>Pedido</th><th>Produto</th><th>Valor</th><th>Cliente</th><th>${pend ? "Ação" : "Entregue"}</th></tr>
${os.map((o) => `<tr><td>${fmtDateTime(new Date(o.created_at))}</td><td>${orderCode(o.id)}</td><td>${o.qty}x ${esc(o.product_name)}</td><td>${brl(o.total_cents)}<br><span class="muted">${o.pay_method === "pix_chave" ? "🔑 chave" : o.pay_method === "saldo" ? "💰 saldo" : "⚡ MP"}</span></td><td>+${esc(String(o.customer_jid).split("@")[0])}</td>
<td>${pend ? (o.pay_method === "pix_chave" ? `${o.claimed_paid_at ? '<span class="pill">cliente disse que pagou</span><br>' : ""}${form("pedido_aprovar", csrf, `<input type="hidden" name="id" value="${o.id}"><button>Aprovar</button>`, { inline: true, confirm: "Confirmou o Pix no banco?" })}` : `<span class="muted">aguardando Mercado Pago · vence ${fmtDateTime(new Date(o.expires_at))}</span>`) : `${o.delivered_at ? fmtDateTime(new Date(o.delivered_at)) : "—"}${o.status === "sem_estoque" ? " ⚠️ parcial" : ""}`}</td></tr>`).join("") || `<tr><td colspan="6" class="muted">${pend ? "Nenhum Pix aguardando." : "Nenhuma venda ainda."}</td></tr>`}</table></div>`;
  },

  async clientes(ctx, s, csrf, q, now) {
    const params: unknown[] = [s.id];
    let where = "c.store_id = $1";
    if (q.busca) { params.push(`%${q.busca}%`); where += " AND (c.name ILIKE $2 OR c.jid ILIKE $2 OR c.phone ILIKE $2)"; }
    const cs = await ctx.db.query<any>(`SELECT c.*, (SELECT COUNT(*) FROM orders o WHERE o.store_id = c.store_id AND o.customer_jid = c.jid AND o.status IN ('entregue','sem_estoque'))::int AS compras,
      (SELECT COALESCE(SUM(total_cents),0) FROM orders o WHERE o.store_id = c.store_id AND o.customer_jid = c.jid AND o.status IN ('entregue','sem_estoque'))::int AS gasto,
      (SELECT human_until FROM conversations v WHERE v.session = c.store_id AND v.jid = c.jid) AS human_until
      FROM customers c WHERE ${where} ORDER BY c.last_inbound_at DESC NULLS LAST LIMIT 200`, params);
    return `<form method="get" action="/painel" class="row"><input type="hidden" name="s" value="clientes"><input name="busca" placeholder="Buscar nome ou número" value="${esc(q.busca ?? "")}"><button class="ghost">Buscar</button></form>
<p class="muted">✉️ Mensagem individual só para quem já conversou com a loja (regra antiban). Não existe envio em massa.</p>
<div class="card"><table><tr><th>Cliente</th><th>Compras</th><th>Saldo</th><th>Ações</th></tr>
${cs.map((c) => { const jid = esc(c.jid); const human = c.human_until && new Date(c.human_until) > now; return `<tr><td>${esc(c.name ?? "")}<br><span class="muted">+${esc(c.phone ?? String(c.jid).split("@")[0])} · desde ${fmtDate(new Date(c.created_at))}</span>${c.blocked ? ' <span class="pill">bloqueado</span>' : ""}${human ? ' <span class="pill">🙋 atendimento humano</span>' : ""}</td>
<td>${c.compras} · ${brl(c.gasto)}</td><td>${brl(c.balance_cents)}</td><td>
${form("cliente_saldo", csrf, `<input type="hidden" name="jid" value="${jid}"><input name="delta" placeholder="+5 ou -5" size="6"> <button class="ghost">💰</button>`, { inline: true })}
${form("cliente_msg", csrf, `<input type="hidden" name="jid" value="${jid}"><input name="texto" placeholder="Mensagem" size="16"> <button class="ghost">✉️</button>`, { inline: true })}
${form("cliente_bloquear", csrf, `<input type="hidden" name="jid" value="${jid}"><button class="ghost">${c.blocked ? "Desbloquear" : "Bloquear"}</button>`, { inline: true })}
${human ? form("cliente_devolver", csrf, `<input type="hidden" name="jid" value="${jid}"><button>🤖 Devolver ao bot</button>`, { inline: true }) : ""}</td></tr>`; }).join("") || `<tr><td colspan="4" class="muted">Nenhum cliente ainda.</td></tr>`}</table></div>`;
  },

  async cupons(ctx, s, csrf) {
    const cs = await ctx.db.query<any>("SELECT * FROM coupons WHERE store_id = $1 ORDER BY code", [s.id]);
    const cats = await ctx.db.query<any>("SELECT c.*, (SELECT COUNT(*) FROM products p WHERE p.category_id = c.id)::int n FROM categories c WHERE store_id = $1 ORDER BY sort, name", [s.id]);
    return `<div class="card"><h2>🏷 Cupons</h2><table><tr><th>Código</th><th>Desconto</th><th>Usos</th><th></th></tr>
${cs.map((c) => `<tr><td>${esc(c.code)}</td><td>−${c.pct}%</td><td>${c.uses}/${c.max_uses || "∞"}</td><td>${form("cupom_excluir", csrf, `<input type="hidden" name="code" value="${esc(c.code)}"><button class="ghost">Excluir</button>`, { inline: true })}</td></tr>`).join("") || `<tr><td colspan="4" class="muted">Nenhum cupom.</td></tr>`}</table>
${form("cupom_salvar", csrf, `<div class="row"><div><label>Código</label><input name="code" required maxlength="20"></div><div><label>% desconto</label><input name="pct" type="number" min="1" max="100" required></div><div><label>Limite de usos (0 = livre)</label><input name="max" type="number" min="0" value="0"></div><div style="flex:0"><button>Salvar cupom</button></div></div>`)}</div>
<div class="card"><h2>🗂 Categorias</h2>${cats.map((c) => `<div class="row" style="margin-bottom:6px"><div>${esc(c.name)} <span class="muted">(${c.n} produtos)</span></div><div style="flex:0">${form("categoria_excluir", csrf, `<input type="hidden" name="id" value="${c.id}"><button class="ghost">Excluir</button>`, { inline: true })}</div></div>`).join("") || '<p class="muted">Nenhuma categoria.</p>'}
${form("categoria_criar", csrf, `<div class="row"><div><input name="nome" placeholder="Nova categoria" required maxlength="40"></div><div style="flex:0"><button>Criar</button></div></div>`)}</div>`;
  },

  async grupos(ctx, s, csrf) {
    const gs = await ctx.db.query<any>("SELECT * FROM wa_groups WHERE session = $1 AND is_member = true ORDER BY subject", [s.id]);
    const sc = await ctx.db.query<any>("SELECT ps.*, g.subject FROM promo_schedules ps LEFT JOIN wa_groups g ON g.session = ps.store_id AND g.jid = ps.group_jid WHERE ps.store_id = $1 ORDER BY ps.id", [s.id]);
    const link = s.wa_phone ? `https://wa.me/${s.wa_phone}?text=oi` : "(conecte o número para gerar o link)";
    return `<div class="card ok"><b>🛡 Limites antiban (fixos, não dá pra mudar):</b>
<ul class="muted"><li>No máximo <b>${ANTIBAN.MAX_POSTS_PER_GROUP_PER_DAY} posts por grupo por dia</b>.</li><li>Intervalo aleatório de <b>3 a 8 minutos</b> entre um grupo e outro.</li>
<li>Só posta em grupos em que o número da loja <b>já está</b>. O bot nunca entra em grupo sozinho.</li><li>Sem disparo no privado: o bot só responde quem falou primeiro.</li></ul></div>
<div class="card"><h2>Grupos em que o número está (${gs.length})</h2>
${gs.length ? `<table><tr><th>Grupo</th><th>Admin?</th><th>Propaganda</th></tr>${gs.map((g) => `<tr><td>${esc(g.subject)}</td><td>${g.is_admin ? "✅" : "—"}</td><td>${g.promo_enabled ? "🟢 ligada" : "⚪ desligada"} ${form("grupo_promo", csrf, `<input type="hidden" name="jid" value="${esc(g.jid)}"><button class="ghost">${g.promo_enabled ? "Desligar" : "Ligar"}</button>`, { inline: true })}</td></tr>`).join("")}</table><p class="muted">Com a propaganda desligada, nenhum agendamento posta naquele grupo.</p>` : '<p class="muted">Nenhum grupo encontrado. Adicione o número da loja a um grupo pelo celular e clique em Atualizar.</p>'}
${form("grupos_atualizar", csrf, `<button class="ghost">🔄 Atualizar lista</button>`)}</div>
<div class="card"><h2>📅 Agendar propaganda</h2>${form("agendamento_criar", csrf, `
<div class="row"><div><label>Grupo</label><select name="grupo" required>${gs.map((g) => `<option value="${esc(g.jid)}">${esc(g.subject)}</option>`).join("")}</select></div>
<div><label>Horários (até ${ANTIBAN.MAX_SCHEDULE_TIMES_PER_GROUP}, separados por vírgula)</label><input name="horarios" placeholder="09:00, 14:00, 20:00" required></div></div>
<label>Texto (o link da loja é colocado no final automaticamente)</label><textarea name="texto" required maxlength="1500" placeholder="🔥 Promoção só hoje!"></textarea>
<label>Imagem (opcional)</label><input type="file" name="imagem" accept="image/*"><br><br><button>Agendar</button>`, { multipart: true })}
<p class="muted">Link incluído: ${esc(link)}</p></div>
<div class="card"><h2>Agendamentos</h2>${sc.length ? `<table><tr><th>Grupo</th><th>Horários</th><th>Texto</th><th></th></tr>${sc.map((x) => `<tr><td>${esc(x.subject ?? x.group_jid)}</td><td>${esc(x.times.join(", "))}</td><td>${esc(String(x.text).slice(0, 80))}${x.image ? " 🖼" : ""}</td><td>
${form("agendamento_toggle", csrf, `<input type="hidden" name="id" value="${x.id}"><button class="ghost">${x.active ? "Pausar" : "Ativar"}</button>`, { inline: true })}
${form("agendamento_excluir", csrf, `<input type="hidden" name="id" value="${x.id}"><button class="danger">Excluir</button>`, { inline: true })}</td></tr>`).join("")}</table>` : '<p class="muted">Nenhum agendamento.</p>'}</div>`;
  },

  async avaliacoes(ctx, s) {
    const rs = await ctx.db.query<any>("SELECT * FROM store_reviews WHERE store_id = $1 ORDER BY created_at DESC LIMIT 200", [s.id]);
    const avg = rs.length ? (rs.reduce((a, r) => a + r.stars, 0) / rs.length).toFixed(1) : "—";
    return `<div class="card stat"><small>Nota média</small><b>${avg}</b><small>${rs.length} avaliações</small></div>
<div class="card"><table><tr><th>Quando</th><th>Nota</th><th>Cliente</th><th>Comentário</th></tr>
${rs.map((r) => `<tr><td>${fmtDateTime(new Date(r.created_at))}</td><td>${"⭐".repeat(r.stars)}</td><td>+${esc(String(r.customer_jid).split("@")[0])}</td><td>${esc(r.comment ?? "")}</td></tr>`).join("") || '<tr><td colspan="4" class="muted">Nenhuma avaliação ainda. O bot pede sozinho depois de cada compra.</td></tr>'}</table></div>`;
  },

  async divulgar(ctx, s, csrf) {
    const link = s.wa_phone ? `https://wa.me/${s.wa_phone}?text=oi` : null;
    return `<div class="card"><h2>🔗 Link da sua loja</h2>${link ? `<p><a href="${link}" target="_blank">${link}</a></p><p class="muted">Coloque na bio, nos stories e nos seus grupos.</p>` : '<p class="muted">Conecte o número da loja para gerar o link.</p>'}</div>
<div class="card"><h2>📢 Novidade para seus clientes</h2>
<p class="muted">Para proteger seu número, <b>não existe disparo em massa</b>. A novidade fica guardada por 7 dias e cada cliente recebe <b>quando mandar a próxima mensagem</b> para a loja.</p>
${form("aviso_clientes", csrf, `<textarea name="texto" required maxlength="1000" placeholder="Ex: 🔥 Promoção só hoje! Use o cupom VIP10 e ganhe 10% off."></textarea><br><br><button>Salvar novidade</button>`)}</div>
<div class="card"><h2>🚀 Divulgação na ${esc(BRAND.name)}</h2><p>Status: <b>${s.listed_platform ? "ligada" : "desligada"}</b>. Com ela ligada, sua loja entra no rodízio "loja nova" e "oferta do dia" nos grupos da plataforma.</p>
${form("divulgar_toggle", csrf, `<button>${s.listed_platform ? "Desligar" : "Ligar"} divulgação</button>`)}</div>`;
  },

  async config(ctx, s, csrf) {
    const mode = s.mp_token_enc ? (s.pix_key && s.pix_mode === "chave" ? "🔑 Sempre chave (aprovação manual)" : "⚡ Pix automático (Mercado Pago)") : s.pix_key ? "🔑 Pix por chave (aprovação manual)" : "🧪 Nenhum Pix ligado";
    const hook = `${ctx.config.publicUrl}/webhooks/mp/loja/${s.id}/${s.hook_key}`;
    return `<div class="card"><h2>🏪 Loja</h2>${form("config_loja", csrf, `
<div class="row"><div><label>Nome</label><input name="nome" value="${esc(s.name)}" maxlength="40" required></div><div><label>Cashback em saldo (%)</label><input name="cashback" type="number" min="0" max="50" value="${s.cashback_pct}"></div></div>
<label>Mensagem de boas-vindas</label><textarea name="boas_vindas" maxlength="600">${esc(s.welcome ?? "")}</textarea>
<label>Texto de suporte (ex.: horário, contato)</label><input name="suporte" value="${esc(s.support_text ?? "")}" maxlength="200" style="width:100%">
<label><input type="checkbox" name="ia" ${s.ai_enabled ? "checked" : ""}> 🧠 Responder dúvidas do catálogo com IA ${ctx.ai.enabled ? "" : "(a IA está desligada no servidor)"}</label><br><button>Salvar</button>`)}</div>
<div class="card"><h2>💳 Como você recebe</h2><p>Modo atual: <b>${mode}</b>. O dinheiro sempre cai direto na <b>sua</b> conta.</p>
<h2>⚡ Pix automático (Mercado Pago) ${s.mp_token_enc ? "✅ conectado" : "desligado"}</h2>
<details><summary>📘 Passo a passo pra criar o token</summary><ol class="muted"><li>No app do Mercado Pago, cadastre uma <b>chave Pix</b>.</li><li>No navegador, entre em <b>mercadopago.com.br/developers/panel/app</b> com a mesma conta.</li><li><b>Criar aplicação</b> → Pagamentos online → CheckoutAPI.</li><li>Em <b>Credenciais de produção</b>, copie o <b>Access Token</b> (começa com APP_USR-) e cole abaixo.</li><li>Opcional: em <b>Webhooks</b>, cadastre a URL <code>${esc(hook)}</code> (evento Pagamentos) e cole a <b>assinatura secreta</b> abaixo.</li></ol></details>
${form("config_mp", csrf, `<div class="row"><div><label>Access Token (fica criptografado e nunca é mostrado de volta)</label><input name="token" placeholder="APP_USR-…" autocomplete="off"></div><div><label>Assinatura secreta do webhook (opcional)</label><input name="segredo" autocomplete="off" placeholder="${s.mp_webhook_secret_enc ? "•••• salva" : ""}"></div><div style="flex:0"><button>Conectar Pix</button></div></div>`)}
${s.mp_token_enc ? form("config_mp_remover", csrf, `<button class="danger">Desconectar Mercado Pago</button>`, { confirm: "Desconectar o Mercado Pago?" }) : ""}
<h2>🔑 Pix por chave (aprovação manual) ${s.pix_key ? "✅" : "sem chave"}</h2>
<p class="muted">O cliente recebe um Pix copia e cola com o valor certo pra sua chave, paga, digita "Já paguei" e pode mandar o comprovante. Você confere no banco e aprova pelo bot da plataforma (<b>aprovar CÓDIGO</b>) ou aqui em 🧾 Vendas → Pix aguardando. Funciona sem Mercado Pago.</p>
${form("config_chave", csrf, `<div class="row"><div><label>Chave (CPF/CNPJ/e-mail/+55/aleatória)</label><input name="chave" value="${esc(s.pix_key ?? "")}"></div><div><label>Nome do recebedor (como no banco)</label><input name="nome" value="${esc(s.pix_name ?? "")}" maxlength="25"></div><div><label>Cidade</label><input name="cidade" value="${esc(s.pix_city ?? "")}" maxlength="15"></div></div>
<label>Se tiver Mercado Pago e chave, usar:</label><select name="modo"><option value="auto" ${s.pix_mode !== "chave" ? "selected" : ""}>⚡ Automático (Mercado Pago); chave só se o MP falhar</option><option value="chave" ${s.pix_mode === "chave" ? "selected" : ""}>🔑 Sempre chave, eu aprovo manualmente</option></select><br><br><button>Salvar chave</button>`)}
${s.pix_key ? form("config_chave_remover", csrf, `<button class="ghost">Remover chave</button>`) : ""}</div>
<div class="card"><h2>🎨 Visual da loja</h2><p class="muted">O banner aparece junto da mensagem de boas-vindas; o rodapé vai no fim do menu.</p>${form("config_visual", csrf, `
<label>Banner (horizontal, ex. 1280×640)</label><input type="file" name="banner" accept="image/*"><label>Rodapé (até 300 caracteres)</label><input name="rodape" maxlength="300" value="${esc(s.footer ?? "")}" placeholder="📲 Suporte · Entrega 24h · Garantia 7 dias" style="width:100%"><br><br><button>Salvar visual</button>`, { multipart: true })}
${form("banner_remover", csrf, `<button class="ghost">Remover banner</button>`)}</div>
<p class="muted">ID da loja: ${esc(s.id)} · Assinatura até ${fmtDate(new Date(s.expires_at))} · Para trocar o número, use 📱 Conectar número ou o bot da plataforma → 🏪 Minha loja.</p>`;
  },

  async plano(ctx, s, csrf, _q, now) {
    const plans = await listPlans(ctx.db);
    const pend = await ctx.db.query<any>(
      "SELECT po.*, p.name AS plan_name FROM platform_orders po JOIN plans p ON p.id = po.plan_id WHERE po.store_id = $1 AND po.status = 'pendente' AND po.expires_at > $2 ORDER BY po.created_at DESC LIMIT 3", [s.id, now]);
    const hist = await ctx.db.query<any>("SELECT * FROM subscriptions WHERE store_id = $1 ORDER BY id DESC LIMIT 20", [s.id]);
    const label: Record<string, string> = { pix: "Plano pago (Pix)", teste: "Teste grátis", cupom: "Cupom", indicacao: "Bônus de indicação", admin: "Liberado pela plataforma" };
    const pendHtml = (await Promise.all(pend.map(async (o) => `<div class="card ok"><b>Pix do plano ${esc(o.plan_name)} · ${brl(o.amount_cents)}</b> <span class="muted">vence ${fmtDateTime(new Date(o.expires_at))}</span>
${o.copia_cola ? `<p><img alt="QR Code Pix" width="220" style="background:#fff;padding:8px;border-radius:12px" src="${await QRCode.toDataURL(o.copia_cola, { margin: 1, width: 220 })}"></p>
<label>Pix copia e cola</label><textarea readonly onclick="this.select()">${esc(o.copia_cola)}</textarea>` : '<p class="muted">Pix sendo gerado…</p>'}
${form("plano_verificar", csrf, `<input type="hidden" name="id" value="${esc(o.id)}"><button>✅ Já paguei, verificar</button>`)}
<p class="muted">A loja também é liberada sozinha assim que o Mercado Pago confirmar.</p></div>`))).join("");
    return `<div class="grid"><div class="card stat"><small>Situação</small><b>${s.blocked ? "🚫 Bloqueada" : isStoreActive(s, now) ? "✅ Ativa" : "⛔ Pausada"}</b><small>${s.blocked ? "fale com o suporte da plataforma" : isStoreActive(s, now) ? "tudo funcionando" : "renove para voltar na hora"}</small></div>
<div class="card stat"><small>Vencimento</small><b>${fmtDate(new Date(s.expires_at))}</b><small>${daysLeft(new Date(s.expires_at), now)} dias restantes</small></div></div>
${pendHtml}
<div class="card"><h2>💎 Renovar com Pix</h2><p class="muted">Os dias são somados ao vencimento atual (ou a partir de hoje, se já venceu). Pagamento pelo Pix da plataforma, liberação automática.</p>
${plans.length ? plans.map((p) => form("plano_pagar", csrf, `<input type="hidden" name="plano" value="${p.id}"><div class="row"><div><b>${esc(p.name)}</b> · ${brl(p.price_cents)}${p.label ? ` <span class="pill">${esc(p.label)}</span>` : ""}</div><div><input name="cupom" placeholder="Cupom (opcional)" maxlength="30"></div><div style="flex:0"><button>Gerar Pix</button></div></div>`)).join("") : '<p class="muted">Nenhum plano disponível no momento.</p>'}</div>
<div class="card"><h2>Histórico</h2><table><tr><th>Quando</th><th>O quê</th><th>Dias</th><th>Valor</th></tr>${hist.map((h) => `<tr><td>${fmtDateTime(new Date(h.created_at))}</td><td>${esc(label[h.source] ?? h.source)}</td><td>+${h.days}</td><td>${brl(h.amount_cents)}</td></tr>`).join("") || '<tr><td colspan="4" class="muted">Nada ainda.</td></tr>'}</table></div>`;
  },

  async indicacao(ctx, s) {
    const u = await ctx.db.one<{ ref_code: string }>("SELECT ref_code FROM platform_users WHERE phone = $1", [s.owner_phone]);
    if (!u) return '<p class="muted">Fale com o bot da plataforma para gerar seu link.</p>';
    const joined = (await ctx.db.one<{ n: number }>("SELECT COUNT(*)::int n FROM platform_users WHERE referred_by = $1", [u.ref_code]))!.n;
    const subs = (await ctx.db.one<{ n: number }>("SELECT COUNT(*)::int n FROM platform_users WHERE referred_by = $1 AND referral_rewarded = true", [u.ref_code]))!.n;
    const link = await centralLink(ctx, `Quero criar minha loja (indicação ${u.ref_code})`);
    return `<div class="card"><h2>🔗 Seu link de indicação</h2><textarea readonly onclick="this.select()">${esc(link)}</textarea>
<p class="muted">Cada pessoa que assinar um plano pelo seu link te dá <b>+${ctx.config.referralBonusDays} dias grátis</b>. Cada pessoa que entrar vale 1 chance no sorteio semanal.</p></div>
<div class="grid"><div class="card stat"><small>Entraram pelo seu link</small><b>${joined}</b></div><div class="card stat"><small>Assinaram</small><b>${subs}</b></div></div>`;
  },

  async seguranca(ctx, s, csrf) {
    const sess = await ctx.db.one<{ n: number }>("SELECT COUNT(*)::int n FROM panel_sessions WHERE store_id = $1 AND expires_at > $2", [s.id, ctx.clock.now()]);
    const ev = await ctx.db.query<any>("SELECT * FROM events WHERE store_id = $1 AND kind = 'atividade' ORDER BY id DESC LIMIT 50", [s.id]);
    return `<div class="grid"><div class="card stat"><small>Tokens</small><b>🔒</b><small>Mercado Pago, sessão do WhatsApp e estoque criptografados (AES-256-GCM)</small></div>
<div class="card stat"><small>Pagamentos</small><b>✅</b><small>Conferidos no Mercado Pago (status + valor + referência)</small></div>
<div class="card stat"><small>Acessos abertos</small><b>${sess?.n ?? 0}</b><small>sessões de até 7 dias</small>${form("sair_outros", csrf, `<br><button class="ghost">Sair de todos os outros acessos</button>`)}</div></div>
<div class="card"><h2>Atividades da loja</h2><table><tr><th>Quando</th><th>Quem</th><th>O quê</th></tr>${ev.map((e) => `<tr><td>${fmtDateTime(new Date(e.created_at))}</td><td>${esc(e.data?.actor)}</td><td>${esc(e.data?.text)}</td></tr>`).join("") || '<tr><td colspan="3" class="muted">Nada ainda.</td></tr>'}</table></div>`;
  },
};

// ───────────────────────── Ações (POST) ─────────────────────────

type ActionResult = { flash: string; section: string; error?: boolean };
const ok = (section: string, flash: string): ActionResult => ({ section, flash });
const bad = (section: string, flash: string): ActionResult => ({ section, flash, error: true });

export async function runAction(ctx: AppCtx, storeId: string, sidHash: string, action: string, b: Fields, ip: string): Promise<ActionResult> {
  const now = ctx.clock.now();
  const db = ctx.db;
  const act = (text: string) => logActivity(db, now, storeId, "dono", text);
  const ownProduct = async (id: number) => db.one<any>("SELECT * FROM products WHERE id = $1 AND store_id = $2", [id, storeId]);

  switch (action) {
    case "produto_criar":
    case "produto_editar": {
      const editing = action === "produto_editar";
      const id = Number(f(b, "id"));
      const prev = editing ? await ownProduct(id) : null;
      if (editing && !prev) return bad("produtos", "Produto não encontrado.");
      const nome = f(b, "nome");
      const preco = parseBRL(f(b, "preco"));
      if (nome.length < 2 || nome.length > 80) return bad("produtos", "Nome deve ter de 2 a 80 caracteres.");
      if (!preco) return bad("produtos", "Preço inválido.");
      const tipo = editing ? prev.type : f(b, "tipo");
      if (!TYPE_LABEL[tipo]) return bad("produtos", "Tipo inválido.");
      const cat = f(b, "categoria") ? Number(f(b, "categoria")) : null;
      if (cat && !(await db.one("SELECT 1 FROM categories WHERE id = $1 AND store_id = $2", [cat, storeId]))) return bad("produtos", "Categoria inválida.");
      const conteudo = f(b, "conteudo");
      if (!editing && (tipo === "link" || tipo === "texto") && !conteudo) return bad("produtos", "Informe o link ou texto que será entregue.");
      const grupo = f(b, "grupo") || null;
      if (tipo === "grupo") {
        if (!grupo && !editing) return bad("produtos", "Escolha o grupo.");
        if (grupo && !(await db.one("SELECT 1 FROM wa_groups WHERE session = $1 AND jid = $2 AND is_member = true", [storeId, grupo]))) return bad("produtos", "O número da loja não está nesse grupo.");
      }
      const dias = f(b, "dias") ? Math.max(1, Math.min(3650, Number(f(b, "dias")))) : null;
      const foto = file(b, "foto");
      const arq = file(b, "arquivo");
      if ((foto && foto.data.length > 5 * 1024 * 1024) || (arq && arq.data.length > MAX_FILE)) return bad("produtos", "Arquivo grande demais (foto até 5 MB, arquivo até 15 MB).");
      if (foto && !foto.mime.startsWith("image/")) return bad("produtos", "A foto precisa ser uma imagem.");
      if (!editing) {
        const r = await db.one<{ id: number }>(
          `INSERT INTO products (store_id, category_id, name, description, price_cents, type, fixed_content_enc, file_data, file_name, file_mime, photo, photo_mime, group_jid, access_days, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,
          [storeId, cat, nome, f(b, "descricao") || null, preco, tipo, conteudo ? ctx.crypto.encrypt(conteudo) : null,
            tipo === "arquivo" && arq ? arq.data : null, arq?.name ?? null, arq?.mime ?? null, foto?.data ?? null, foto?.mime ?? null,
            tipo === "grupo" ? grupo : null, tipo === "grupo" ? dias : null, now]);
        await act(`Criou produto "${nome}"`);
        return ok("produtos", tipo === "estoque" ? `Produto criado (#${r!.id}). Agora adicione o estoque.` : "Produto criado.");
      }
      await db.query(
        `UPDATE products SET name = $3, price_cents = $4, description = $5, category_id = $6, max_per_order = $7,
           fixed_content_enc = COALESCE($8, fixed_content_enc), photo = COALESCE($9, photo), photo_mime = COALESCE($10, photo_mime),
           file_data = COALESCE($11, file_data), file_name = COALESCE($12, file_name), file_mime = COALESCE($13, file_mime),
           group_jid = COALESCE($14, group_jid), access_days = CASE WHEN type = 'grupo' THEN $15 ELSE access_days END
         WHERE id = $1 AND store_id = $2`,
        [id, storeId, nome, preco, f(b, "descricao") || null, cat, Math.max(1, Math.min(100, Number(f(b, "max")) || 10)),
          conteudo ? ctx.crypto.encrypt(conteudo) : null, foto?.data ?? null, foto?.mime ?? null,
          prev.type === "arquivo" && arq ? arq.data : null, arq?.name ?? null, arq?.mime ?? null, grupo, dias]);
      await act(`Editou produto "${nome}"`);
      return ok("produtos", "Produto salvo.");
    }
    case "produto_toggle": {
      const r = await db.query("UPDATE products SET active = NOT active WHERE id = $1 AND store_id = $2 RETURNING name", [Number(f(b, "id")), storeId]);
      return r.length ? ok("produtos", "Produto atualizado.") : bad("produtos", "Produto não encontrado.");
    }
    case "produto_excluir": {
      const id = Number(f(b, "id"));
      const p = await ownProduct(id);
      if (!p) return bad("produtos", "Produto não encontrado.");
      const used = await db.one("SELECT 1 FROM orders WHERE product_id = $1 LIMIT 1", [id]);
      if (used) { await db.query("UPDATE products SET active = false WHERE id = $1", [id]); await act(`Pausou produto "${p.name}" (tem vendas)`); return ok("produtos", "O produto tem vendas registradas, então foi pausado em vez de excluído."); }
      await db.query("DELETE FROM products WHERE id = $1 AND store_id = $2", [id, storeId]);
      await act(`Excluiu produto "${p.name}"`);
      return ok("produtos", "Produto excluído.");
    }
    case "estoque_add": {
      const id = Number(f(b, "id"));
      const txt = file(b, "arquivo");
      const list = [f(b, "lista"), txt ? txt.data.toString("utf8") : ""].join("\n");
      try {
        const n = await addStock(db, ctx.crypto, storeId, id, list, now);
        await act(`Adicionou ${n} itens ao estoque`);
        return ok("produtos", `${n} item(ns) adicionados ao estoque.`);
      } catch { return bad("produtos", "Produto de estoque não encontrado."); }
    }
    case "categoria_criar": {
      const nome = f(b, "nome");
      if (nome.length < 1 || nome.length > 40) return bad("cupons", "Nome inválido.");
      await db.query("INSERT INTO categories (store_id, name) VALUES ($1,$2)", [storeId, nome]);
      return ok("cupons", "Categoria criada.");
    }
    case "categoria_excluir":
      await db.query("DELETE FROM categories WHERE id = $1 AND store_id = $2", [Number(f(b, "id")), storeId]);
      return ok("cupons", "Categoria excluída (os produtos ficaram sem categoria).");
    case "cupom_salvar": {
      const code = f(b, "code").toUpperCase().replace(/[^A-Z0-9_-]/g, "");
      const pct = Number(f(b, "pct"));
      const max = Number(f(b, "max")) || null;
      if (!code || !(pct >= 1 && pct <= 100)) return bad("cupons", "Código ou desconto inválido.");
      await db.query(`INSERT INTO coupons (store_id, code, pct, max_uses) VALUES ($1,$2,$3,$4)
        ON CONFLICT (store_id, code) DO UPDATE SET pct = EXCLUDED.pct, max_uses = EXCLUDED.max_uses, active = true`, [storeId, code, pct, max]);
      await act(`Salvou cupom ${code} (−${pct}%)`);
      return ok("cupons", "Cupom salvo.");
    }
    case "cupom_excluir":
      await db.query("DELETE FROM coupons WHERE store_id = $1 AND code = $2", [storeId, f(b, "code")]);
      return ok("cupons", "Cupom excluído.");
    case "pedido_aprovar": {
      const r = await approveManualOrder(ctx, storeId, f(b, "id"), "dono");
      return r === "aprovado" ? ok("vendas", "Pedido aprovado e entregue.") : bad("vendas", r === "ja_processado" ? "Esse pedido já foi entregue." : "Pedido não encontrado.");
    }
    case "cliente_saldo": {
      const raw = f(b, "delta").replace(/\s/g, "");
      const neg = raw.startsWith("-");
      const cents = parseBRL(raw.replace(/^[+-]/, ""));
      if (!cents) return bad("clientes", "Valor inválido.");
      const d = neg ? -cents : cents;
      const r = await db.query("UPDATE customers SET balance_cents = GREATEST(0, balance_cents + $3) WHERE store_id = $1 AND jid = $2 RETURNING balance_cents", [storeId, f(b, "jid"), d]);
      if (!r.length) return bad("clientes", "Cliente não encontrado.");
      await act(`Ajustou saldo de ${f(b, "jid").split("@")[0]} (${d > 0 ? "+" : "−"}${brl(Math.abs(d))})`);
      return ok("clientes", "Saldo atualizado.");
    }
    case "cliente_msg": {
      const texto = f(b, "texto");
      if (!texto) return bad("clientes", "Escreva a mensagem.");
      const st = await sendText(ctx, db, storeId, f(b, "jid"), texto.slice(0, 1500));
      return st === "pendente" ? ok("clientes", "Mensagem na fila de envio.") : bad("clientes", "Bloqueado pela regra antiban: esse contato nunca falou com a loja.");
    }
    case "cliente_bloquear":
      await db.query("UPDATE customers SET blocked = NOT blocked WHERE store_id = $1 AND jid = $2", [storeId, f(b, "jid")]);
      await act(`Bloqueou/desbloqueou ${f(b, "jid").split("@")[0]}`);
      return ok("clientes", "Cliente atualizado.");
    case "cliente_devolver":
      await setHuman(db, storeId, f(b, "jid"), null, now);
      return ok("clientes", "Conversa devolvida ao bot.");
    case "grupos_atualizar":
      await ctx.wa.refreshGroups?.(storeId).catch(() => {});
      return ok("grupos", ctx.wa.get(storeId)?.connected ? "Lista de grupos atualizada." : "O número não está conectado agora.");
    case "agendamento_criar": {
      const grupo = f(b, "grupo");
      if (!(await db.one("SELECT 1 FROM wa_groups WHERE session = $1 AND jid = $2 AND is_member = true", [storeId, grupo]))) return bad("grupos", "O número da loja não está nesse grupo.");
      const v = validateScheduleTimes(f(b, "horarios").split(/[,\s;]+/));
      if (!v.ok) return bad("grupos", v.error);
      const used = await db.query<{ times: string[] }>("SELECT times FROM promo_schedules WHERE store_id = $1 AND group_jid = $2 AND active = true", [storeId, grupo]);
      const totalTimes = used.reduce((a, x) => a + x.times.length, 0) + v.times.length;
      if (totalTimes > ANTIBAN.MAX_POSTS_PER_GROUP_PER_DAY) return bad("grupos", `Esse grupo já tem horários demais: o limite é ${ANTIBAN.MAX_POSTS_PER_GROUP_PER_DAY} posts por dia.`);
      const texto = f(b, "texto");
      if (!texto) return bad("grupos", "Escreva o texto.");
      const img = file(b, "imagem");
      if (img && (!img.mime.startsWith("image/") || img.data.length > 5 * 1024 * 1024)) return bad("grupos", "Imagem inválida (até 5 MB).");
      const link = s_link(await getStore(db, storeId));
      await db.query("INSERT INTO promo_schedules (store_id, group_jid, text, image, image_mime, times, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)",
        [storeId, grupo, link ? `${texto}\n\n🛒 ${link}` : texto, img?.data ?? null, img?.mime ?? null, v.times, now]);
      await act(`Agendou propaganda (${v.times.join(", ")})`);
      return ok("grupos", "Agendamento criado.");
    }
    case "agendamento_toggle":
      await db.query("UPDATE promo_schedules SET active = NOT active WHERE id = $1 AND store_id = $2", [Number(f(b, "id")), storeId]);
      return ok("grupos", "Agendamento atualizado.");
    case "agendamento_excluir":
      await db.query("DELETE FROM promo_schedules WHERE id = $1 AND store_id = $2", [Number(f(b, "id")), storeId]);
      return ok("grupos", "Agendamento excluído.");
    case "aviso_clientes": {
      const t = f(b, "texto");
      if (!t) return bad("divulgar", "Escreva a novidade.");
      await db.query("INSERT INTO notices (session, audience, text, expires_at, created_at) VALUES ($1,'clientes',$2,$3,$4)", [storeId, t.slice(0, 1000), new Date(now.getTime() + 7 * DAY_MS), now]);
      await act("Salvou novidade para clientes");
      return ok("divulgar", "Novidade salva. Cada cliente recebe quando mandar a próxima mensagem.");
    }
    case "divulgar_toggle":
      await db.query("UPDATE stores SET listed_platform = NOT listed_platform WHERE id = $1", [storeId]);
      return ok("divulgar", "Divulgação atualizada.");
    case "config_loja": {
      const nome = f(b, "nome");
      if (nome.length < 2 || nome.length > 40) return bad("config", "Nome deve ter de 2 a 40 caracteres.");
      const cb = Math.max(0, Math.min(50, Number(f(b, "cashback")) || 0));
      await db.query("UPDATE stores SET name = $2, welcome = $3, support_text = $4, cashback_pct = $5, ai_enabled = $6 WHERE id = $1",
        [storeId, nome, f(b, "boas_vindas") || null, f(b, "suporte") || null, cb, !!b.ia?.value]);
      await act("Atualizou dados da loja");
      return ok("config", "Configurações salvas.");
    }
    case "config_mp": {
      const token = f(b, "token");
      const secret = f(b, "segredo");
      if (!token && !secret) return bad("config", "Cole o Access Token.");
      if (token) {
        if (!/^(APP_USR|TEST)-[\w-]{20,}$/.test(token)) return bad("config", "Token com formato inválido (deve começar com APP_USR-).");
        const valid = await ctx.mp.validateToken(token).catch(() => false);
        if (!valid) return bad("config", "O Mercado Pago recusou esse token.");
        await db.query("UPDATE stores SET mp_token_enc = $2 WHERE id = $1", [storeId, ctx.crypto.encrypt(token)]);
      }
      if (secret) await db.query("UPDATE stores SET mp_webhook_secret_enc = $2 WHERE id = $1", [storeId, ctx.crypto.encrypt(secret)]);
      await act("Conectou Mercado Pago");
      return ok("config", "Mercado Pago conectado ✅");
    }
    case "config_mp_remover":
      await db.query("UPDATE stores SET mp_token_enc = NULL, mp_webhook_secret_enc = NULL WHERE id = $1", [storeId]);
      await act("Desconectou Mercado Pago");
      return ok("config", "Mercado Pago desconectado.");
    case "config_chave": {
      const chave = f(b, "chave");
      if (chave.length < 5 || chave.length > 77) return bad("config", "Chave Pix inválida.");
      await db.query("UPDATE stores SET pix_key = $2, pix_name = $3, pix_city = $4, pix_mode = $5 WHERE id = $1",
        [storeId, chave, f(b, "nome") || null, f(b, "cidade") || null, f(b, "modo") === "chave" ? "chave" : "auto"]);
      await act("Salvou chave Pix");
      return ok("config", "Chave Pix salva.");
    }
    case "config_chave_remover":
      await db.query("UPDATE stores SET pix_key = NULL, pix_mode = 'auto' WHERE id = $1", [storeId]);
      return ok("config", "Chave removida.");
    case "config_visual": {
      const ban = file(b, "banner");
      if (ban && (!ban.mime.startsWith("image/") || ban.data.length > 5 * 1024 * 1024)) return bad("config", "Banner inválido (imagem até 5 MB).");
      await db.query("UPDATE stores SET footer = $2, banner = COALESCE($3, banner), banner_mime = COALESCE($4, banner_mime) WHERE id = $1",
        [storeId, f(b, "rodape").slice(0, 300) || null, ban?.data ?? null, ban?.mime ?? null]);
      return ok("config", "Visual salvo.");
    }
    case "banner_remover":
      await db.query("UPDATE stores SET banner = NULL, banner_mime = NULL WHERE id = $1", [storeId]);
      return ok("config", "Banner removido.");
    case "wa_conectar":
      if (!ctx.wa.start) return bad("whatsapp", "Conexão com WhatsApp desligada neste servidor.");
      if (ctx.wa.get(storeId)?.connected) return ok("whatsapp", "O número já está conectado.");
      await ctx.wa.start(storeId);
      await act("Pediu QR Code para conectar o número");
      return ok("whatsapp", "Gerando QR Code… aguarde alguns segundos.");
    case "wa_reconectar":
      if (!ctx.wa.restart) return bad("whatsapp", "Conexão com WhatsApp desligada neste servidor.");
      await ctx.wa.restart(storeId);
      await act("Pediu reconexão do número");
      return ok("whatsapp", "Reconectando… se a sessão tiver sido encerrada no celular, gere um novo QR Code.");
    case "grupo_promo": {
      const r = await db.query<{ promo_enabled: boolean }>("UPDATE wa_groups SET promo_enabled = NOT promo_enabled WHERE session = $1 AND jid = $2 RETURNING promo_enabled", [storeId, f(b, "jid")]);
      if (!r.length) return bad("grupos", "Grupo não encontrado.");
      await act(`${r[0].promo_enabled ? "Ligou" : "Desligou"} propaganda num grupo`);
      return ok("grupos", r[0].promo_enabled ? "Propaganda ligada nesse grupo (limites antiban continuam valendo)." : "Propaganda desligada nesse grupo.");
    }
    case "plano_pagar": {
      const st = await getStore(db, storeId);
      if (!st) return bad("plano", "Loja não encontrada.");
      const cupom = f(b, "cupom").toUpperCase() || null;
      try {
        await createPlanOrder(ctx, st.owner_phone, Number(f(b, "plano")), cupom);
        await act("Gerou Pix de renovação");
        return ok("plano", "Pix gerado. Pague pelo QR Code ou copia e cola abaixo.");
      } catch (e) {
        ctx.log.warn({ err: String(e), store: storeId }, "falha ao gerar Pix de plano pelo painel");
        return bad("plano", "Não consegui gerar o Pix agora. Tente de novo em instantes.");
      }
    }
    case "plano_verificar": {
      const o = await db.one<{ pay_id: string | null }>("SELECT pay_id FROM platform_orders WHERE id = $1 AND store_id = $2", [f(b, "id"), storeId]);
      if (!o?.pay_id) return bad("plano", "Pagamento não encontrado.");
      let r: ConfirmResult;
      try { r = await confirmPlatformPayment(ctx, o.pay_id); } catch { return bad("plano", "Não consegui consultar o Mercado Pago agora. Tente de novo em instantes."); }
      const msg: Record<ConfirmResult, string> = {
        confirmado: "✅ Pagamento confirmado! Sua loja foi renovada.", ja_processado: "✅ Esse pagamento já foi confirmado.",
        nao_aprovado: "⏳ O Mercado Pago ainda não confirmou. Se acabou de pagar, aguarde um minuto.", desconhecido: "Pagamento não encontrado.",
        valor_incorreto: "⚠️ O valor pago não confere com o Pix gerado. Fale com o suporte.",
      };
      return r === "confirmado" || r === "ja_processado" ? ok("plano", msg[r]) : bad("plano", msg[r]);
    }
    case "wa_desconectar":
      await ctx.wa.logout?.(storeId);
      await db.query("UPDATE stores SET wa_status = 'desconectado', wa_phone = NULL WHERE id = $1", [storeId]);
      await act("Desconectou o número da loja");
      return ok("whatsapp", "Número desconectado.");
    case "sair_outros":
      await db.query("DELETE FROM panel_sessions WHERE store_id = $1 AND sid_hash <> $2", [storeId, sidHash]);
      await act(`Encerrou outros acessos (IP ${ip})`);
      return ok("seguranca", "Outros acessos encerrados.");
    default:
      return bad("visao", "Ação desconhecida.");
  }
}

const s_link = (s: StoreRow | undefined) => (s?.wa_phone ? `https://wa.me/${s.wa_phone}?text=oi` : null);

export async function salesCsv(ctx: AppCtx, storeId: string): Promise<string> {
  const os = await ctx.db.query<any>("SELECT * FROM orders WHERE store_id = $1 AND status IN ('entregue','sem_estoque') ORDER BY created_at DESC", [storeId]);
  const q = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const rows = [["data", "pedido", "produto", "quantidade", "total", "desconto", "cupom", "pagamento", "cliente", "status"].join(";")];
  for (const o of os) rows.push([fmtDateTime(new Date(o.created_at)), orderCode(o.id), o.product_name, o.qty, (o.total_cents / 100).toFixed(2).replace(".", ","),
    (o.discount_cents / 100).toFixed(2).replace(".", ","), o.coupon ?? "", o.pay_method, String(o.customer_jid).split("@")[0], o.status].map(q).join(";"));
  return "\ufeff" + rows.join("\r\n");
}

export { centralLink };
