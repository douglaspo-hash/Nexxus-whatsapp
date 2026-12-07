import type { Db } from "./db/db.js";

/** Registro de atividades (aparece em Central da Loja → Segurança e nas métricas do dono). */
export async function logEvent(db: Db, now: Date, storeId: string | null, kind: string, data: Record<string, unknown> = {}) {
  await db.query("INSERT INTO events (store_id, kind, data, created_at) VALUES ($1,$2,$3,$4)", [storeId, kind, JSON.stringify(data), now]);
}

export const logActivity = (db: Db, now: Date, storeId: string, actor: string, text: string) =>
  logEvent(db, now, storeId, "atividade", { actor, text });
