/**
 * Limites antiban FIXOS no servidor. Não existe configuração para afrouxar:
 * o lojista não consegue mudar nada disso pelo painel.
 */
export const ANTIBAN = Object.freeze({
  MAX_POSTS_PER_GROUP_PER_DAY: 3,
  MIN_GAP_BETWEEN_GROUPS_MS: 3 * 60_000,
  MAX_GAP_BETWEEN_GROUPS_MS: 8 * 60_000,
  MAX_SCHEDULE_TIMES_PER_GROUP: 3,
  TYPING_MIN_MS: 1_200,
  TYPING_MAX_MS: 6_000,
  /** Intervalo mínimo entre duas mensagens seguidas no mesmo número */
  MIN_GAP_BETWEEN_MESSAGES_MS: 900,
});

export const isGroupJid = (jid: string) => jid.endsWith("@g.us");
export const isPrivateJid = (jid: string) => jid.endsWith("@s.whatsapp.net") || jid.endsWith("@lid");

/** Intervalo aleatório entre posts em grupos diferentes: 3 a 8 minutos. */
export function groupGapMs(rnd: number): number {
  const r = Math.min(Math.max(rnd, 0), 0.999999);
  return Math.round(ANTIBAN.MIN_GAP_BETWEEN_GROUPS_MS + r * (ANTIBAN.MAX_GAP_BETWEEN_GROUPS_MS - ANTIBAN.MIN_GAP_BETWEEN_GROUPS_MS));
}

/** Próximo horário possível para um post em grupo, respeitando o espaçamento. */
export function nextGroupSlot(lastScheduled: Date | null, now: Date, rnd: number): Date {
  if (!lastScheduled) return now;
  const earliest = lastScheduled.getTime() + groupGapMs(rnd);
  return new Date(Math.max(now.getTime(), earliest));
}

export type PostCheck = { ok: true } | { ok: false; reason: "nao_membro" | "limite_diario" };

export function checkGroupPost(input: { isMember: boolean; postsToday: number }): PostCheck {
  if (!input.isMember) return { ok: false, reason: "nao_membro" };
  if (input.postsToday >= ANTIBAN.MAX_POSTS_PER_GROUP_PER_DAY) return { ok: false, reason: "limite_diario" };
  return { ok: true };
}

/** Tempo de "digitando…" proporcional ao tamanho do texto. */
export function typingDelayMs(text: string, rnd: number): number {
  const base = ANTIBAN.TYPING_MIN_MS + (text?.length ?? 0) * 30;
  return Math.round(Math.min(ANTIBAN.TYPING_MAX_MS, base) + rnd * 700);
}

/** Valida horários de agendamento (HH:MM, máx. 3 por grupo, sem repetição). */
export function validateScheduleTimes(times: string[]): { ok: true; times: string[] } | { ok: false; error: string } {
  const clean = [...new Set(times.map((t) => t.trim()).filter(Boolean))];
  if (!clean.length) return { ok: false, error: "Informe pelo menos um horário." };
  if (clean.length > ANTIBAN.MAX_SCHEDULE_TIMES_PER_GROUP)
    return { ok: false, error: `No máximo ${ANTIBAN.MAX_SCHEDULE_TIMES_PER_GROUP} horários por grupo por dia.` };
  for (const t of clean) if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) return { ok: false, error: `Horário inválido: ${t} (use HH:MM).` };
  return { ok: true, times: clean.sort() };
}
