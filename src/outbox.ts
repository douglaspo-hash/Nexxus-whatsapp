import type { AppCtx } from "./ctx.js";
import { CENTRAL } from "./ctx.js";
import type { Db } from "./db/db.js";
import { isGroupJid } from "./antiban.js";

export type OutKind = "text" | "image" | "document" | "group_add" | "group_remove";

export interface OutPayload {
  text?: string;
  caption?: string;
  /** imagem/arquivo em base64 */
  dataB64?: string;
  mime?: string;
  fileName?: string;
  /** para group_add/group_remove: jid do participante */
  participant?: string;
  /** referência para o worker tratar o resultado (ex.: group_access id) */
  ref?: string;
  /** post de divulgação: checa de novo se ainda é membro na hora de enviar */
  promo?: boolean;
  /** binários lidos do banco na hora do envio (não duplicam na fila) */
  photoOfProduct?: number;
  bannerOfStore?: string;
  productId?: number;
}

export interface EnqueueInput {
  session: string;
  jid: string;
  kind: OutKind;
  payload: OutPayload;
  notBefore?: Date;
  dedupeKey?: string;
}

/**
 * Regra antiban de mensagens no privado: o bot só escreve para quem falou primeiro.
 * - número central: a pessoa precisa existir em platform_users (só é criada quando ela manda mensagem)
 * - número da loja: o cliente precisa ter first_inbound_at preenchido
 */
export async function mayMessagePrivately(db: Db, session: string, jid: string): Promise<boolean> {
  if (session === CENTRAL) {
    const r = await db.one("SELECT 1 FROM platform_users WHERE jid = $1", [jid]);
    return !!r;
  }
  const r = await db.one("SELECT 1 FROM customers WHERE store_id = $1 AND jid = $2 AND first_inbound_at IS NOT NULL", [session, jid]);
  return !!r;
}

export async function mayPostInGroup(db: Db, session: string, jid: string): Promise<boolean> {
  const r = await db.one("SELECT 1 FROM wa_groups WHERE session = $1 AND jid = $2 AND is_member = true", [session, jid]);
  return !!r;
}

/** Enfileira uma mensagem. Retorna o status gravado ("pendente" ou "bloqueado"). */
export async function enqueue(ctx: Pick<AppCtx, "clock">, db: Db, m: EnqueueInput): Promise<"pendente" | "bloqueado" | "duplicado"> {
  const now = ctx.clock.now();
  let allowed: boolean;
  if (m.kind === "group_add" || m.kind === "group_remove") allowed = isGroupJid(m.jid) && m.session !== CENTRAL;
  else if (isGroupJid(m.jid)) allowed = await mayPostInGroup(db, m.session, m.jid);
  else allowed = await mayMessagePrivately(db, m.session, m.jid);
  const status = allowed ? "pendente" : "bloqueado";
  const rows = await db.query(
    `INSERT INTO outbox (session, jid, kind, payload, not_before, status, dedupe_key, created_at, last_error)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (dedupe_key) DO NOTHING RETURNING id`,
    [m.session, m.jid, m.kind, JSON.stringify(m.payload), m.notBefore ?? now, status, m.dedupeKey ?? null, now,
      allowed ? null : "antiban: destinatário não iniciou conversa / número não é membro do grupo"],
  );
  if (!rows.length) return "duplicado";
  return status;
}

/** Atalho para texto. */
export const sendText = (ctx: Pick<AppCtx, "clock">, db: Db, session: string, jid: string, text: string, dedupeKey?: string) =>
  enqueue(ctx, db, { session, jid, kind: "text", payload: { text }, dedupeKey });
