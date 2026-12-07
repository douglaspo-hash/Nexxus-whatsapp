/**
 * IDENTIDADE DA MARCA — único lugar para trocar nome, slogan, cores, logo e contato.
 * Marca provisória escolhida pelo dono: NEXXUS (pode ser ajustada aqui).
 * Não use "Zap", "Whats" ou "WhatsApp" no nome do produto (marca registrada da Meta).
 * As cores viram variáveis CSS no painel (ver brandCss()).
 */
export const BRAND = Object.freeze({
  name: "NEXXUS",                    // nome do produto
  slogan: "Sua loja vendendo sozinha, 24h",
  storeHubName: "Central da Loja",   // nome do painel web do lojista
  colors: {
    primary: "#7C3AED",              // roxo
    secondary: "#C026D3",            // magenta
    accent: "#22D3EE",               // ciano
    background: "#0E0B1A",           // fundo escuro (tema roxo escuro do painel)
    surface: "#1A1530",              // cartões sobre o fundo escuro
    light: "#F5F3FF",                // texto claro / fundos claros
    text: "#F5F3FF",
    muted: "#A89EC9",
    danger: "#F04438",
  },
  logoPath: "/static/logo.png",      // arquivo em /public/logo.png (recortado de brand/nexxus-identidade.png)
  supportContact: "",                // ex.: "+55 35 9xxxx-xxxx" ou e-mail; vazio = usa SUPPORT_TEXT
  emailDomain: "exemplo.com.br",     // domínio usado no e-mail fictício do pagador no Mercado Pago
});

export function brandCss(): string {
  const c = BRAND.colors;
  return `:root{--brand-primary:${c.primary};--brand-secondary:${c.secondary};--brand-accent:${c.accent};--brand-bg:${c.background};--brand-surface:${c.surface};--brand-text:${c.text};--brand-muted:${c.muted};--brand-danger:${c.danger};--brand-light:${c.light};--brand-gradient:linear-gradient(135deg,${c.primary},${c.secondary})}`;
}
