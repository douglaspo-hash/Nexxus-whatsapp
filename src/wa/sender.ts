import type { AppCtx } from "../ctx.js";
import type { WaTransport } from "./transport.js";
import { ANTIBAN, isGroupJid, typingDelayMs } from "../antiban.js";
import { mayPostInGroup, type OutPayload } from "../outbox.js";
import { handleGroupAddResult } from "../store/groups.js";
import { recordError } from "../errors.js";

/** Tentativas antes de marcar 'erro' (fica visível no Painel do Dono e pode ser reenviada). */
export const MAX_SEND_ATTEMPTS = 8;
/** Espera até a próxima tentativa: 30 s, 1 min, 2 min… até 30 min. */
export const retryDelayMs = (attempts: number) => Math.min(30 * 60_000, 30_000 * 2 ** Math.max(0, attempts - 1));

export type Sleep = (ms: number) => Promise<void>;
export const realSleep: Sleep = (ms) => new Promise((r) => setTimeout(r, ms));

interface OutRow { id: number; session: string; jid: string; kind: string; payload: OutPayload; attempts: number }

/**
 * Envia UMA mensagem vencida da fila da sessão, com "digitando…" e atraso humano.
 * Retorna true se processou algo. A reserva (status 'enviando') impede envio duplo entre processos.
 */
export async function processOne(ctx: AppCtx, session: string, wa: WaTransport, sleep: Sleep = realSleep): Promise<boolean> {
  if (!wa.connected) return false;
  const now = ctx.clock.now();
  const row = await ctx.db.one<OutRow>(
    `UPDATE outbox SET status = 'enviando', attempts = attempts + 1, locked_at = $2 WHERE id = (
       SELECT id FROM outbox WHERE session = $1 AND status = 'pendente' AND not_before <= $2 ORDER BY not_before, id LIMIT 1 FOR UPDATE SKIP LOCKED
     ) RETURNING id, session, jid, kind, payload, attempts`, [session, now]);
  if (!row) return false;
  const p = row.payload ?? {};
  try {
    if (p.promo && !(await mayPostInGroup(ctx.db, session, row.jid))) {
      await ctx.db.query("UPDATE outbox SET status = 'bloqueado', last_error = 'antiban: número não é mais membro do grupo' WHERE id = $1", [row.id]);
      return true;
    }
    switch (row.kind) {
      case "text":
        await humanTyping(ctx, wa, row.jid, p.text ?? "", sleep);
        await wa.sendText(row.jid, p.text ?? "");
        break;
      case "image": {
        const img = await resolveImage(ctx, p);
        await humanTyping(ctx, wa, row.jid, p.caption ?? "", sleep);
        if (img) await wa.sendImage(row.jid, img.data, img.mime, p.caption);
        else if (p.caption) await wa.sendText(row.jid, p.caption);
        break;
      }
      case "document": {
        const f = await ctx.db.one<{ file_data: Buffer; file_mime: string | null; file_name: string | null }>("SELECT file_data, file_mime, file_name FROM products WHERE id = $1", [p.productId]);
        if (!f?.file_data) throw new Error("arquivo do produto não encontrado");
        await humanTyping(ctx, wa, row.jid, "", sleep);
        await wa.sendDocument(row.jid, Buffer.from(f.file_data), f.file_mime || "application/octet-stream", f.file_name || "arquivo", p.caption);
        break;
      }
      case "group_add": {
        const status = await wa.groupAdd(row.jid, p.participant!);
        const invite = status === "200" ? null : await wa.groupInviteCode(row.jid).catch(() => null);
        await handleGroupAddResult(ctx, Number(p.ref), status, invite);
        break;
      }
      case "group_remove":
        await wa.groupRemove(row.jid, p.participant!);
        break;
      default:
        throw new Error("tipo desconhecido: " + row.kind);
    }
    await ctx.db.query("UPDATE outbox SET status = 'enviado', sent_at = $2 WHERE id = $1", [row.id, ctx.clock.now()]);
    await sleep(ANTIBAN.MIN_GAP_BETWEEN_MESSAGES_MS + Math.round(ctx.random() * 600));
  } catch (e) {
    const err = String(e instanceof Error ? e.message : e).slice(0, 500);
    const final = row.attempts >= MAX_SEND_ATTEMPTS;
    // se nem o banco responder aqui, a linha fica 'enviando' e a rotina "fila-travada" devolve para a fila
    await ctx.db.query("UPDATE outbox SET status = $2, last_error = $3, not_before = $4 WHERE id = $1",
      [row.id, final ? "erro" : "pendente", err, new Date(ctx.clock.now().getTime() + retryDelayMs(row.attempts))]).catch(() => {});
    ctx.log.warn({ err, id: row.id, session, attempts: row.attempts }, "falha ao enviar mensagem");
    if (final) await recordError(ctx, "envio", new Error(`mensagem #${row.id} para ${row.jid.split("@")[0]} falhou ${row.attempts}x: ${err}`), session);
  }
  return true;
}

async function humanTyping(ctx: AppCtx, wa: WaTransport, jid: string, text: string, sleep: Sleep) {
  if (isGroupJid(jid)) { await sleep(typingDelayMs(text, ctx.random())); return; }
  await wa.typing(jid, true).catch(() => {});
  await sleep(typingDelayMs(text, ctx.random()));
  await wa.typing(jid, false).catch(() => {});
}

async function resolveImage(ctx: AppCtx, p: OutPayload): Promise<{ data: Buffer; mime: string } | null> {
  if (p.dataB64) return { data: Buffer.from(p.dataB64, "base64"), mime: p.mime || "image/png" };
  if (p.photoOfProduct) {
    const r = await ctx.db.one<{ photo: Buffer | null; photo_mime: string | null }>("SELECT photo, photo_mime FROM products WHERE id = $1", [p.photoOfProduct]);
    return r?.photo ? { data: Buffer.from(r.photo), mime: r.photo_mime || "image/jpeg" } : null;
  }
  if (p.bannerOfStore) {
    const r = await ctx.db.one<{ banner: Buffer | null; banner_mime: string | null }>("SELECT banner, banner_mime FROM stores WHERE id = $1", [p.bannerOfStore]);
    return r?.banner ? { data: Buffer.from(r.banner), mime: r.banner_mime || "image/jpeg" } : null;
  }
  return null;
}

/**
 * Mensagens presas em 'enviando' (processo caiu/travou no meio) voltam para a fila.
 * Sem `now`: na subida do servidor, devolve todas. Com `now`: só as reservadas há mais de 5 min.
 * Garantia "pelo menos uma vez": se o processo caiu depois de enviar e antes de marcar, a mensagem pode sair de novo.
 */
export async function recoverStuck(ctx: AppCtx, now?: Date) {
  if (!now) { await ctx.db.query("UPDATE outbox SET status = 'pendente', locked_at = NULL WHERE status = 'enviando'"); return; }
  await ctx.db.query("UPDATE outbox SET status = 'pendente', locked_at = NULL WHERE status = 'enviando' AND (locked_at IS NULL OR locked_at < $1)",
    [new Date(now.getTime() - 5 * 60_000)]);
}
