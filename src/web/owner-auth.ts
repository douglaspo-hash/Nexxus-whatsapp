import { randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { AppCtx } from "../ctx.js";
import { randomToken, sha256 } from "../lib/crypto.js";
import { DAY_MS, MIN_MS } from "../lib/format.js";
import { logEvent } from "../activity.js";

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number, opts: { N: number; r: number; p: number }) => Promise<Buffer>;

export const OWNER_SETUP_MINUTES = 30;
export const OWNER_SESSION_DAYS = 7;
export const OWNER_MIN_PASSWORD = 10;
const PW_KEY = "owner_password";

/** scrypt$N$salt$hash (salt e hash em base64). A senha nunca é guardada nem registrada em log. */
export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const h = await scrypt(pw, salt, 32, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$${salt.toString("base64")}$${h.toString("base64")}`;
}

export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const [alg, n, salt, hash] = stored.split("$");
  if (alg !== "scrypt" || !salt || !hash) return false;
  const expected = Buffer.from(hash, "base64");
  const got = await scrypt(pw, Buffer.from(salt, "base64"), expected.length, { N: Number(n), r: 8, p: 1 });
  return got.length === expected.length && timingSafeEqual(got, expected);
}

export async function ownerPasswordHash(ctx: AppCtx): Promise<string | null> {
  return (await ctx.db.one<{ v: string }>("SELECT v FROM settings WHERE k = $1", [PW_KEY]))?.v ?? null;
}

/** Gera link de uso único (30 min) para definir/redefinir a senha. Invalida links anteriores ainda não usados. */
export async function createOwnerSetupLink(ctx: AppCtx): Promise<string> {
  const token = randomToken(32);
  const now = ctx.clock.now();
  await ctx.db.query("DELETE FROM owner_setup_tokens WHERE used_at IS NULL");
  await ctx.db.query("INSERT INTO owner_setup_tokens (token_hash, expires_at, created_at) VALUES ($1,$2,$3)",
    [sha256(token), new Date(now.getTime() + OWNER_SETUP_MINUTES * MIN_MS), now]);
  await logEvent(ctx.db, now, null, "dono_painel", { text: "link de definição de senha gerado" });
  return `${ctx.config.publicUrl}/dono/definir-senha?k=${token}`;
}

export async function setupTokenValid(ctx: AppCtx, token: string): Promise<boolean> {
  return !!(await ctx.db.one("SELECT 1 FROM owner_setup_tokens WHERE token_hash = $1 AND used_at IS NULL AND expires_at > $2", [sha256(token || ""), ctx.clock.now()]));
}

/** Consome o link, grava a senha, derruba sessões antigas e abre uma nova. */
export async function consumeSetupLink(ctx: AppCtx, token: string, password: string, ip: string): Promise<{ sid: string } | { error: string }> {
  if (password.length < OWNER_MIN_PASSWORD) return { error: `A senha precisa ter pelo menos ${OWNER_MIN_PASSWORD} caracteres.` };
  const hash = await hashPassword(password);
  const now = ctx.clock.now();
  const ok = await ctx.db.tx(async (db) => {
    const r = await db.one("UPDATE owner_setup_tokens SET used_at = $2 WHERE token_hash = $1 AND used_at IS NULL AND expires_at > $2 RETURNING token_hash", [sha256(token || ""), now]);
    if (!r) return false;
    await db.query("INSERT INTO settings (k, v) VALUES ($1,$2) ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v", [PW_KEY, hash]);
    await db.query("DELETE FROM owner_sessions");
    return true;
  });
  if (!ok) return { error: "Link expirado ou já usado. Gere outro." };
  await logEvent(ctx.db, now, null, "dono_painel", { text: `senha definida (IP ${ip})` });
  return { sid: await createOwnerSession(ctx, ip) };
}

export async function createOwnerSession(ctx: AppCtx, ip: string): Promise<string> {
  const sid = randomToken(32);
  const now = ctx.clock.now();
  await ctx.db.query("INSERT INTO owner_sessions (sid_hash, csrf, ip, expires_at, created_at) VALUES ($1,$2,$3,$4,$5)",
    [sha256(sid), randomToken(18), ip, new Date(now.getTime() + OWNER_SESSION_DAYS * DAY_MS), now]);
  return sid;
}

export async function getOwnerSession(ctx: AppCtx, sid: string | undefined) {
  if (!sid) return null;
  return (await ctx.db.one<{ sid_hash: string; csrf: string }>("SELECT sid_hash, csrf FROM owner_sessions WHERE sid_hash = $1 AND expires_at > $2", [sha256(sid), ctx.clock.now()])) ?? null;
}

/** Freio de força bruta: 5 erros por IP em 15 min bloqueiam aquele IP por 15 min. */
export class LoginLimiter {
  private fails = new Map<string, { n: number; first: number }>();
  constructor(private max = 5, private windowMs = 15 * MIN_MS) {}
  blocked(ip: string, now = Date.now()) {
    const f = this.fails.get(ip);
    if (!f) return false;
    if (now - f.first > this.windowMs) { this.fails.delete(ip); return false; }
    return f.n >= this.max;
  }
  fail(ip: string, now = Date.now()) {
    const f = this.fails.get(ip);
    if (!f || now - f.first > this.windowMs) this.fails.set(ip, { n: 1, first: now });
    else f.n++;
  }
  reset(ip: string) { this.fails.delete(ip); }
}
