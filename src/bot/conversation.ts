import type { Db } from "../db/db.js";

export type ConvState = Record<string, any> & { step?: string };

export async function getConversation(db: Db, session: string, jid: string) {
  return db.one<{ state: ConvState; human_until: Date | null }>("SELECT state, human_until FROM conversations WHERE session = $1 AND jid = $2", [session, jid]);
}

export async function setConversation(db: Db, session: string, jid: string, state: ConvState, now: Date) {
  await db.query(
    `INSERT INTO conversations (session, jid, state, updated_at) VALUES ($1,$2,$3,$4)
     ON CONFLICT (session, jid) DO UPDATE SET state = EXCLUDED.state, updated_at = EXCLUDED.updated_at`,
    [session, jid, JSON.stringify(state), now]);
}

export async function setHuman(db: Db, session: string, jid: string, until: Date | null, now: Date) {
  await db.query(
    `INSERT INTO conversations (session, jid, state, human_until, updated_at) VALUES ($1,$2,'{}'::jsonb,$3,$4)
     ON CONFLICT (session, jid) DO UPDATE SET human_until = EXCLUDED.human_until, updated_at = EXCLUDED.updated_at`,
    [session, jid, until, now]);
}

/** Normaliza o texto digitado: minúsculas, sem acento, sem "/" no começo. */
export function norm(text: string): string {
  return (text || "").trim().toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/^[/!#.]+/, "");
}
