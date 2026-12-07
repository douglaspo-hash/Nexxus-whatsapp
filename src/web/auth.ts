import { BRAND } from "../brand.js";
import type { AppCtx } from "../ctx.js";
import { randomToken, sha256 } from "../lib/crypto.js";
import { DAY_MS, MIN_MS } from "../lib/format.js";
import { logActivity } from "../activity.js";

export const LOGIN_LINK_MINUTES = 20;
export const SESSION_DAYS = 7;

/** Link pessoal de acesso único (vale 20 min). Só o hash fica no banco. */
export async function createLoginLink(ctx: AppCtx, storeId: string): Promise<string> {
  const token = randomToken(24);
  const now = ctx.clock.now();
  await ctx.db.query("INSERT INTO login_tokens (token_hash, store_id, expires_at) VALUES ($1,$2,$3)", [sha256(token), storeId, new Date(now.getTime() + LOGIN_LINK_MINUTES * MIN_MS)]);
  return `${ctx.config.publicUrl}/painel/entrar?k=${token}`;
}

/** Troca o link por uma sessão (cookie). O link só funciona uma vez. */
export async function consumeLoginLink(ctx: AppCtx, token: string, ip: string): Promise<{ sid: string; storeId: string } | null> {
  const now = ctx.clock.now();
  const row = await ctx.db.one<{ store_id: string }>(
    "UPDATE login_tokens SET used_at = $2 WHERE token_hash = $1 AND used_at IS NULL AND expires_at > $2 RETURNING store_id", [sha256(token || ""), now]);
  if (!row) return null;
  const sid = randomToken(32);
  await ctx.db.query("INSERT INTO panel_sessions (sid_hash, store_id, csrf, expires_at) VALUES ($1,$2,$3,$4)",
    [sha256(sid), row.store_id, randomToken(18), new Date(now.getTime() + SESSION_DAYS * DAY_MS)]);
  await logActivity(ctx.db, now, row.store_id, "dono", `Login na ${BRAND.storeHubName} (IP ${ip})`);
  return { sid, storeId: row.store_id };
}

export async function getSession(ctx: AppCtx, sid: string | undefined) {
  if (!sid) return null;
  return ctx.db.one<{ store_id: string; csrf: string; sid_hash: string }>(
    "SELECT store_id, csrf, sid_hash FROM panel_sessions WHERE sid_hash = $1 AND expires_at > $2", [sha256(sid), ctx.clock.now()]) ?? null;
}
