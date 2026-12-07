import { BRAND, brandCss } from "../brand.js";

export const esc = (s: unknown) =>
  String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

export const SECTIONS: [string, string][] = [
  ["visao", "📊 Visão geral"],
  ["whatsapp", "📱 Conectar número"],
  ["produtos", "📦 Produtos"],
  ["vendas", "🧾 Vendas"],
  ["clientes", "👥 Clientes"],
  ["cupons", "🏷 Cupons e categorias"],
  ["grupos", "📣 Grupos e propaganda"],
  ["avaliacoes", "⭐ Avaliações"],
  ["divulgar", "📢 Divulgar"],
  ["config", "⚙️ Configurações"],
  ["plano", "💎 Plano e renovação"],
  ["indicacao", "🤝 Indique e ganhe"],
  ["seguranca", "🛡 Segurança"],
];

const CSS = `${brandCss()}
*{box-sizing:border-box}body{margin:0;font-family:Inter,system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:var(--brand-bg);color:var(--brand-text)}
a{color:var(--brand-accent)}header{display:flex;align-items:center;gap:12px;padding:14px 20px;border-bottom:1px solid #ffffff14;background:#0b0916}
header img{width:36px;height:36px;border-radius:10px}header b{font-size:18px;letter-spacing:.5px}header span{color:var(--brand-muted);font-size:13px}
.wrap{display:flex;flex-direction:column;min-height:calc(100vh - 65px)}nav{display:flex;overflow-x:auto;gap:4px;padding:10px;border-bottom:1px solid #ffffff14;-webkit-overflow-scrolling:touch}
nav a{display:block;padding:9px 12px;border-radius:10px;color:var(--brand-light);text-decoration:none;font-size:14px;white-space:nowrap}
nav a.on{background:var(--brand-gradient);color:#fff}nav a:hover:not(.on){background:#ffffff0d}
main{flex:1;padding:14px;max-width:1100px;min-width:0}h1{font-size:22px;margin:0 0 16px}h2{font-size:16px;margin:22px 0 10px;color:var(--brand-light)}
.card{background:var(--brand-surface);border:1px solid #ffffff12;border-radius:14px;padding:16px;margin-bottom:14px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:12px}.stat b{display:block;font-size:22px;margin-top:4px}.stat small{color:var(--brand-muted)}
table{width:100%;border-collapse:collapse;font-size:14px;display:block;overflow-x:auto}th,td{text-align:left;padding:8px;border-bottom:1px solid #ffffff10;vertical-align:top}th{color:var(--brand-muted);font-weight:500}
input,select,textarea{background:#0e0b1a;color:var(--brand-text);border:1px solid #ffffff22;border-radius:9px;padding:8px 10px;font:inherit;max-width:100%}
textarea{width:100%;min-height:90px}label{display:block;font-size:13px;color:var(--brand-muted);margin:8px 0 4px}
button,.btn{background:var(--brand-gradient);color:#fff;border:0;border-radius:9px;padding:10px 14px;min-height:40px;font:inherit;cursor:pointer;text-decoration:none;display:inline-block}
button.ghost{background:transparent;border:1px solid #ffffff2a}button.danger{background:var(--brand-danger)}
.row{display:flex;gap:10px;flex-wrap:wrap;align-items:end}.row>*{flex:1;min-width:140px}input,select{min-height:40px}.inline{display:inline}
.warn{border-left:4px solid #f59e0b}.ok{border-left:4px solid var(--brand-accent)}.muted{color:var(--brand-muted);font-size:13px}
.flash{padding:10px 14px;border-radius:10px;margin-bottom:14px;background:#22d3ee1f;border:1px solid #22d3ee55}.flash.err{background:#f044381f;border-color:#f0443866}
.pill{display:inline-block;padding:2px 8px;border-radius:99px;background:#ffffff14;font-size:12px}
@media(min-width:900px){.wrap{flex-direction:row}nav{display:block;width:230px;flex-shrink:0;border-bottom:0;border-right:1px solid #ffffff14;padding:14px}nav a{margin-bottom:2px;white-space:normal}main{padding:22px}table{display:table}}`;

export function page(title: string, body: string): string {
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · ${esc(BRAND.name)}</title><link rel="icon" href="${BRAND.logoPath}"><style>${CSS}</style></head><body>${body}</body></html>`;
}

/** Casca comum (mobile-first): cabeçalho, menu de seções e conteúdo. */
export function shell(o: { title: string; heading: string; sub: string; nav: [string, string, string][]; active: string; body: string; flash?: string | null; error?: boolean; logoutHref: string }): string {
  const nav = o.nav.map(([k, l, href]) => `<a class="${k === o.active ? "on" : ""}" href="${href}">${l}</a>`).join("") + `<a href="${o.logoutHref}">Sair</a>`;
  return page(o.title, `
<header><img src="${BRAND.logoPath}" alt=""><div><b>${esc(o.heading)}</b> <span>· ${esc(o.sub)}</span></div></header>
<div class="wrap"><nav>${nav}</nav><main><h1>${esc(o.title.split(" · ")[0])}</h1>${o.flash ? `<div class="flash ${o.error ? "err" : ""}">${esc(o.flash)}</div>` : ""}${o.body}</main></div>`);
}

export function layout(o: { storeName: string; section: string; title: string; body: string; flash?: string | null; error?: boolean }): string {
  return shell({
    title: `${o.title} · ${o.storeName}`, heading: o.storeName, sub: `${BRAND.storeHubName} · ${BRAND.name}`,
    nav: SECTIONS.map(([k, l]) => [k, l, `/painel?s=${k}`]), active: o.section, body: o.body, flash: o.flash, error: o.error, logoutHref: "/painel/sair",
  });
}

/** Formulário de ação com CSRF. `base` muda o destino (Painel do Dono usa /dono/acao). */
export function form(action: string, csrf: string, inner: string, opts: { multipart?: boolean; inline?: boolean; confirm?: string; base?: string } = {}) {
  return `<form method="post" action="${opts.base ?? "/painel/acao"}/${action}" enctype="multipart/form-data" class="${opts.inline ? "inline" : ""}" ${opts.confirm ? `onsubmit="return confirm('${esc(opts.confirm)}')"` : ""}><input type="hidden" name="csrf" value="${esc(csrf)}">${inner}</form>`;
}
