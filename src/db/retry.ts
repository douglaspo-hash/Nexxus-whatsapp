/**
 * Retry para erros transitórios do Postgres/Neon (cold start, conexão derrubada, limite de conexões).
 * Regra de segurança:
 *  - erro ao ABRIR conexão (nada foi executado) → sempre pode repetir;
 *  - conexão caiu NO MEIO do comando → só repete leitura (SELECT/WITH sem escrita), porque a escrita pode ter sido aplicada.
 */
const CONNECT_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH",
  "57P03", /* cannot_connect_now (Neon acordando) */ "53300", /* too_many_connections */ "08001", "08004"]);
const MIDQUERY_CODES = new Set(["ECONNRESET", "EPIPE", "57P01", "57P02", "08000", "08003", "08006", "40001", "40P01"]);
const CONNECT_MSG = /timeout exceeded when trying to connect|Connection terminated due to connection timeout|getaddrinfo|connect ECONNREFUSED|Couldn't connect to compute node|compute node is starting|endpoint is disabled/i;
const MIDQUERY_MSG = /Connection terminated unexpectedly|Client has encountered a connection error|terminating connection|server closed the connection|socket hang up/i;

export type TransientKind = "connect" | "midquery" | null;

export function classifyPgError(e: unknown): TransientKind {
  const err = e as { code?: string; message?: string } | undefined;
  const code = err?.code ?? "";
  const msg = err?.message ?? String(e ?? "");
  if (CONNECT_CODES.has(code) || CONNECT_MSG.test(msg)) return "connect";
  if (MIDQUERY_CODES.has(code) || MIDQUERY_MSG.test(msg)) return "midquery";
  return null;
}

export const isReadOnlySql = (sql: string) => {
  const s = sql.trim().replace(/^\(+/, "").toLowerCase();
  return (s.startsWith("select") || s.startsWith("with")) && !/\b(insert|update|delete|for update|pg_advisory)\b/.test(s);
};

export interface RetryOpts {
  retries?: number;           // tentativas extras (padrão 5)
  baseMs?: number;            // espera inicial (padrão 300 ms)
  maxMs?: number;             // teto da espera (padrão 8 s)
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  onRetry?: (attempt: number, err: unknown, waitMs: number) => void;
  /** decide se o erro pode ser repetido */
  canRetry?: (err: unknown) => boolean;
}

/** Espera exponencial com jitter ("full jitter" pela metade): base·2^n · [0,5..1] limitado a maxMs. */
export function backoffDelay(attempt: number, baseMs: number, maxMs: number, rnd: number): number {
  const exp = Math.min(maxMs, baseMs * 2 ** attempt);
  return Math.round(exp * (0.5 + Math.min(Math.max(rnd, 0), 1) * 0.5));
}

export async function withRetry<T>(fn: () => Promise<T>, o: RetryOpts = {}): Promise<T> {
  const retries = o.retries ?? 5;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const rnd = o.random ?? Math.random;
  const can = o.canRetry ?? ((e: unknown) => classifyPgError(e) !== null);
  for (let attempt = 0; ; attempt++) {
    try { return await fn(); }
    catch (e) {
      if (attempt >= retries || !can(e)) throw e;
      const wait = backoffDelay(attempt, o.baseMs ?? 300, o.maxMs ?? 8_000, rnd());
      o.onRetry?.(attempt + 1, e, wait);
      await sleep(wait);
    }
  }
}
