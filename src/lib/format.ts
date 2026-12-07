export const TZ = "America/Sao_Paulo";
export const DAY_MS = 86_400_000;
export const MIN_MS = 60_000;

/** R$ 9,99 */
export const brl = (cents: number) =>
  "R$ " + (Math.round(Number(cents || 0)) / 100).toFixed(2).replace(".", ",").replace(/\B(?=(\d{3})+(?!\d),)/g, ".");

/** "9,99" | "9.99" | "R$ 1.234,50" -> centavos */
export function parseBRL(input: string): number | null {
  let s = String(input ?? "").replace(/[^\d,.]/g, "");
  if (!s) return null;
  if (s.includes(",")) s = s.replace(/\./g, "").replace(",", ".");
  const v = Number(s);
  if (!Number.isFinite(v) || v <= 0) return null;
  return Math.round(v * 100);
}

export const fmtDate = (d: Date) => d.toLocaleDateString("pt-BR", { timeZone: TZ });
export const fmtDateTime = (d: Date) =>
  d.toLocaleString("pt-BR", { timeZone: TZ, day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });

/** Partes da data/hora em São Paulo */
export function spParts(d: Date) {
  const p = new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(d);
  const g = (t: string) => p.find((x) => x.type === t)?.value ?? "00";
  return { y: g("year"), m: g("month"), d: g("day"), hh: g("hour"), mm: g("minute") };
}

/** Deslocamento atual de São Paulo em minutos (hoje -180, sem horário de verão) */
export function spOffsetMinutes(d: Date): number {
  const p = spParts(d);
  const asUtc = Date.UTC(+p.y, +p.m - 1, +p.d, +p.hh, +p.mm);
  return Math.round((asUtc - Math.floor(d.getTime() / MIN_MS) * MIN_MS) / MIN_MS);
}

/** Meia-noite de hoje em São Paulo */
export function startOfDaySP(d: Date): Date {
  const p = spParts(d);
  const off = spOffsetMinutes(d);
  return new Date(Date.UTC(+p.y, +p.m - 1, +p.d) - off * MIN_MS);
}

/** Converte "HH:MM" de um dia (em SP) para Date */
export function atTimeSP(day: Date, hhmm: string): Date {
  const [h, m] = hhmm.split(":").map(Number);
  return new Date(startOfDaySP(day).getTime() + (h * 60 + m) * MIN_MS);
}

/** Formato exigido pelo Mercado Pago em date_of_expiration: 2026-12-07T13:30:00.000-03:00 */
export function mpDate(d: Date): string {
  const off = spOffsetMinutes(d);
  const local = new Date(d.getTime() + off * MIN_MS).toISOString().replace("Z", "");
  const sign = off < 0 ? "-" : "+";
  const a = Math.abs(off);
  return `${local}${sign}${String(Math.floor(a / 60)).padStart(2, "0")}:${String(a % 60).padStart(2, "0")}`;
}

export const daysLeft = (exp: Date, now: Date) => Math.max(0, Math.ceil((exp.getTime() - now.getTime()) / DAY_MS));

export const onlyDigits = (s: string) => String(s ?? "").replace(/\D/g, "");

export const plural = (n: number, s: string, p = s + "s") => (n === 1 ? s : p);
