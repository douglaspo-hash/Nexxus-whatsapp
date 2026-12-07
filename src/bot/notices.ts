import type { AppCtx } from "../ctx.js";
import { sendText } from "../outbox.js";
import { T } from "./texts.js";

/**
 * Avisos/novidades sem disparo em massa: entregues a cada pessoa quando ELA manda mensagem.
 * Cada aviso chega no máximo uma vez por pessoa (notice_seen).
 */
export async function deliverNotices(ctx: AppCtx, session: string, jid: string, audiences: string[]) {
  const now = ctx.clock.now();
  const rows = await ctx.db.query<{ id: number; text: string }>(
    `SELECT n.id, n.text FROM notices n WHERE n.session = $1 AND n.audience = ANY($2::text[]) AND n.expires_at > $3
       AND NOT EXISTS (SELECT 1 FROM notice_seen s WHERE s.notice_id = n.id AND s.jid = $4) ORDER BY n.id LIMIT 3`,
    [session, audiences, now, jid]);
  for (const n of rows) {
    const ins = await ctx.db.query("INSERT INTO notice_seen (notice_id, jid) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING notice_id", [n.id, jid]);
    if (ins.length) await sendText(ctx, ctx.db, session, jid, T.notice(n.text), `aviso:${n.id}:${jid}`);
  }
}
