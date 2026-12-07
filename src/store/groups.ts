import type { AppCtx } from "../ctx.js";
import { DAY_MS } from "../lib/format.js";
import { enqueue, sendText } from "../outbox.js";
import { T } from "../bot/texts.js";
import { CENTRAL } from "../ctx.js";

async function groupSubject(ctx: AppCtx, storeId: string, jid: string) {
  const g = await ctx.db.one<{ subject: string | null }>("SELECT subject FROM wa_groups WHERE session = $1 AND jid = $2", [storeId, jid]);
  return g?.subject || "do produto";
}

/**
 * Resultado da tentativa de adicionar o comprador ao grupo (chamado pelo worker da fila).
 * status "200" = adicionado. Qualquer outro (403 privacidade, 408, 409…) → envia link de convite no privado.
 */
export async function handleGroupAddResult(ctx: AppCtx, accessId: number, status: string, inviteCode: string | null) {
  const ga = await ctx.db.one<{ id: number; store_id: string; group_jid: string; customer_jid: string; method: string }>(
    "SELECT * FROM group_access WHERE id = $1", [accessId]);
  if (!ga || ga.method !== "pendente") return;
  const subject = await groupSubject(ctx, ga.store_id, ga.group_jid);
  if (status === "200") {
    await ctx.db.query("UPDATE group_access SET method = 'adicionado' WHERE id = $1", [accessId]);
    await sendText(ctx, ctx.db, ga.store_id, ga.customer_jid, T.deliveryGroupAdded(subject), `grupo-ok:${accessId}`);
  } else if (inviteCode) {
    await ctx.db.query("UPDATE group_access SET method = 'convite' WHERE id = $1", [accessId]);
    await sendText(ctx, ctx.db, ga.store_id, ga.customer_jid, T.deliveryGroupInvite(`https://chat.whatsapp.com/${inviteCode}`), `grupo-convite:${accessId}`);
  } else {
    await ctx.db.query("UPDATE group_access SET method = 'falhou' WHERE id = $1", [accessId]);
    await sendText(ctx, ctx.db, ga.store_id, ga.customer_jid, T.deliveryGroupFailed, `grupo-falhou:${accessId}`);
    const owner = await ctx.db.one<{ jid: string }>("SELECT u.jid FROM stores s JOIN platform_users u ON u.phone = s.owner_phone WHERE s.id = $1", [ga.store_id]);
    if (owner) await sendText(ctx, ctx.db, CENTRAL, owner.jid, `⚠️ Não consegui adicionar ${ga.customer_jid.split("@")[0]} ao grupo ${subject}. O número da loja precisa ser *admin* do grupo.`, `grupo-falhou-dono:${accessId}`);
  }
}

/** Validade de acesso a grupo: aviso 2 dias antes e remoção ao vencer. */
export async function runGroupExpiry(ctx: AppCtx) {
  const now = ctx.clock.now();
  const warn = await ctx.db.query<{ id: number; store_id: string; group_jid: string; customer_jid: string; expires_at: Date }>(
    `UPDATE group_access SET warned_at = $1 WHERE id IN (
       SELECT id FROM group_access WHERE expires_at IS NOT NULL AND removed_at IS NULL AND warned_at IS NULL AND expires_at <= $2 AND expires_at > $1
     ) RETURNING *`, [now, new Date(now.getTime() + 2 * DAY_MS)]);
  for (const g of warn) {
    await sendText(ctx, ctx.db, g.store_id, g.customer_jid, T.groupExpiryWarning(await groupSubject(ctx, g.store_id, g.group_jid), new Date(g.expires_at)), `grupo-aviso:${g.id}`);
  }
  const rem = await ctx.db.query<{ id: number; store_id: string; group_jid: string; customer_jid: string }>(
    `UPDATE group_access SET removed_at = $1 WHERE id IN (
       SELECT id FROM group_access WHERE expires_at IS NOT NULL AND removed_at IS NULL AND expires_at <= $1
     ) RETURNING *`, [now]);
  for (const g of rem) {
    // não remove se a pessoa tem outro acesso válido ao mesmo grupo
    const other = await ctx.db.one(
      "SELECT 1 FROM group_access WHERE group_jid = $1 AND customer_jid = $2 AND removed_at IS NULL AND (expires_at IS NULL OR expires_at > $3) AND id <> $4",
      [g.group_jid, g.customer_jid, now, g.id]);
    if (other) continue;
    await enqueue(ctx, ctx.db, { session: g.store_id, jid: g.group_jid, kind: "group_remove", payload: { participant: g.customer_jid }, dedupeKey: `grupo-remove:${g.id}` });
    await sendText(ctx, ctx.db, g.store_id, g.customer_jid, T.groupExpired(await groupSubject(ctx, g.store_id, g.group_jid)), `grupo-fim:${g.id}`);
  }
}
