import { onlyDigits } from "./lib/format.js";

export interface Config {
  databaseUrl: string;
  encryptionKey: string;
  platformMpAccessToken: string;
  platformMpWebhookSecret: string;
  publicUrl: string;
  ownerPhone: string;             // só dígitos
  port: number;
  supportText: string;
  trialDays: number;
  referralBonusDays: number;
  pixMinutes: number;
  aiProvider: string;             // "none" (padrão)
  aiDailyQuota: number;
  /** Chave da rota de operações do Painel do Dono (gera link de senha). Vazia = rota desligada. */
  ownerPanelKey: string;
  /** Texto de apresentação do menu principal (editável no Painel do Dono). Vazio = texto padrão. */
  menuIntro: string;
}

/** Configurações que o dono pode mudar no painel (gravadas na tabela settings). */
export const EDITABLE_SETTINGS = {
  trialDays: "cfg_trial_days",
  referralBonusDays: "cfg_referral_bonus_days",
  supportText: "cfg_support_text",
  menuIntro: "cfg_menu_intro",
} as const;

/** Limpa valores colados com espaços, quebras de linha, aspas ou prefixo "psql". */
export function cleanSecret(v: string | undefined): string {
  if (!v) return "";
  let s = v.trim().replace(/^psql\s+/i, "");
  s = s.replace(/^['"]|['"]$/g, "");
  return s.replace(/\s+/g, "");
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const need = (k: string) => {
    const v = env[k];
    if (!v) throw new Error(`Variável de ambiente obrigatória ausente: ${k}`);
    return v;
  };
  return {
    databaseUrl: cleanSecret(need("DATABASE_URL")),
    encryptionKey: need("ENCRYPTION_KEY"),
    platformMpAccessToken: cleanSecret(need("PLATFORM_MP_ACCESS_TOKEN")),
    platformMpWebhookSecret: (env.PLATFORM_MP_WEBHOOK_SECRET || "").trim(), // opcional: sem ele o webhook recusa tudo e os planos são confirmados pela consulta periódica
    publicUrl: (env.PUBLIC_URL || env.RENDER_EXTERNAL_URL || need("PUBLIC_URL")).replace(/\/+$/, ""),
    ownerPhone: onlyDigits(need("OWNER_PHONE")),
    port: Number(env.PORT || 3000),
    supportText: env.SUPPORT_TEXT || "Fale com o suporte por aqui mesmo: escreva sua dúvida que respondemos assim que possível.",
    trialDays: Number(env.TRIAL_DAYS || 1),
    referralBonusDays: Number(env.REFERRAL_BONUS_DAYS || 7),
    pixMinutes: 30,
    aiProvider: env.AI_PROVIDER || "none",
    aiDailyQuota: Number(env.AI_DAILY_QUOTA || 200),
    ownerPanelKey: (env.OWNER_PANEL_KEY || "").trim(),
    menuIntro: "",
  };
}

/** Aplica sobre a config o que o dono salvou no painel (chamado na subida e depois de salvar). */
export async function applySettingsOverrides(ctx: { config: Config; db: { query<T = any>(sql: string, p?: unknown[]): Promise<T[]> } }) {
  const rows = await ctx.db.query<{ k: string; v: string }>("SELECT k, v FROM settings WHERE k LIKE 'cfg_%'");
  const m = new Map(rows.map((r) => [r.k, r.v]));
  const num = (k: string, min: number, max: number) => { const v = Number(m.get(k)); return Number.isFinite(v) && v >= min && v <= max ? v : null; };
  const td = num(EDITABLE_SETTINGS.trialDays, 0, 30); if (td !== null) ctx.config.trialDays = td;
  const rb = num(EDITABLE_SETTINGS.referralBonusDays, 0, 365); if (rb !== null) ctx.config.referralBonusDays = rb;
  if (m.has(EDITABLE_SETTINGS.supportText) && m.get(EDITABLE_SETTINGS.supportText)) ctx.config.supportText = m.get(EDITABLE_SETTINGS.supportText)!;
  ctx.config.menuIntro = m.get(EDITABLE_SETTINGS.menuIntro) ?? "";
}
