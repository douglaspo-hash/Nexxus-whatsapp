import { PGlite } from "@electric-sql/pglite";
import type { Db } from "../src/db/db.js";
import { migrate } from "../src/db/migrate.js";
import { Crypto } from "../src/lib/crypto.js";
import { FakeClock } from "../src/lib/clock.js";
import type { MpClient, MpPayment, PixRequest } from "../src/payments/mercadopago.js";
import type { AppCtx } from "../src/ctx.js";
import { disabledAi } from "../src/ai.js";
import type { Config } from "../src/config.js";
import { StaticRegistry } from "../src/wa/manager.js";
import type { WaTransport, InboundMessage } from "../src/wa/transport.js";

/** Postgres de verdade (PGlite, em memória) com a mesma interface do app. */
class PgliteDb implements Db {
  constructor(private pg: any, private root: boolean) {}
  async query<T>(sql: string, params: unknown[] = []) {
    const r = await this.pg.query(sql, params);
    return r.rows.map((row: any) => {
      for (const k of Object.keys(row)) if (typeof row[k] === "bigint") row[k] = Number(row[k]);
      return row;
    }) as T[];
  }
  async one<T>(sql: string, params: unknown[] = []) { return (await this.query<T>(sql, params))[0]; }
  async exec(sql: string) { await this.pg.exec(sql); }
  async tx<T>(fn: (db: Db) => Promise<T>): Promise<T> {
    if (!this.root) return fn(this);
    return this.pg.transaction((t: any) => fn(new PgliteDb(t, false)));
  }
  async close() { if (this.root) await this.pg.close(); }
}

export class FakeMp implements MpClient {
  payments = new Map<string, MpPayment & { token: string; req: PixRequest }>();
  idem = new Map<string, string>();
  getCalls = 0;
  failCreate = false;
  validTokens = new Set<string>();
  private seq = 1000;
  async createPix(token: string, req: PixRequest) {
    if (this.failCreate) throw new Error("MP fora do ar");
    const existing = this.idem.get(req.idempotencyKey);
    const id = existing ?? String(++this.seq);
    if (!existing) {
      this.idem.set(req.idempotencyKey, id);
      this.payments.set(id, { id, status: "pending", transactionAmountCents: req.amountCents, externalReference: req.externalReference, token, req });
    }
    return { id, qrCode: `00020126PIX${id}`, qrBase64: Buffer.from(`png-${id}`).toString("base64") };
  }
  async getPayment(token: string, id: string) {
    this.getCalls++;
    const p = this.payments.get(id);
    if (!p || p.token !== token) throw new Error("404");
    return { id: p.id, status: p.status, transactionAmountCents: p.transactionAmountCents, externalReference: p.externalReference };
  }
  async validateToken(token: string) { return this.validTokens.has(token); }
  approve(id: string, amountCents?: number) {
    const p = this.payments.get(id)!;
    p.status = "approved";
    if (amountCents !== undefined) p.transactionAmountCents = amountCents;
  }
}

export class FakeTransport implements WaTransport {
  connected = true;
  sent: { kind: string; jid: string; text?: string; caption?: string; fileName?: string }[] = [];
  addStatus = "200";
  groups: { jid: string; subject: string; isAdmin: boolean }[] = [];
  removed: string[] = [];
  async sendText(jid: string, text: string) { this.sent.push({ kind: "text", jid, text }); }
  async sendImage(jid: string, _d: Buffer, _m: string, caption?: string) { this.sent.push({ kind: "image", jid, caption }); }
  async sendDocument(jid: string, _d: Buffer, _m: string, fileName: string, caption?: string) { this.sent.push({ kind: "document", jid, fileName, caption }); }
  async typing() {}
  async groupAdd(_g: string, _p: string) { return this.addStatus; }
  async groupRemove(g: string, p: string) { this.removed.push(`${g}|${p}`); return "200"; }
  async groupInviteCode() { return "CONVITE123"; }
  async listGroups() { return this.groups; }
}

export const OWNER = "5535900000001";
export const KEY = Buffer.alloc(32, 7).toString("base64");

export function testConfig(): Config {
  return {
    databaseUrl: "pglite://memoria", encryptionKey: KEY, platformMpAccessToken: "APP_USR-plataforma", platformMpWebhookSecret: "segredo-plataforma",
    publicUrl: "https://loja.exemplo.com", ownerPhone: OWNER, port: 0, supportText: "suporte", trialDays: 1, referralBonusDays: 7, pixMinutes: 30,
    aiProvider: "none", aiDailyQuota: 10, ownerPanelKey: "chave-ops-de-teste-1234567890", menuIntro: "",
  };
}

export async function makeCtx(start = new Date("2026-12-07T15:00:00Z")) {
  const pg = new PGlite();
  const db = new PgliteDb(pg, true);
  await migrate(db);
  const clock = new FakeClock(start);
  const mp = new FakeMp();
  const reg = new StaticRegistry();
  let r = 0.5;
  const ctx: AppCtx = {
    db, crypto: new Crypto(KEY), clock, mp, config: testConfig(), ai: disabledAi, wa: reg,
    log: { info() {}, warn() {}, error() {}, debug() {} } as any,
    random: () => r,
  };
  return { ctx, db, clock, mp, reg, setRandom: (v: number) => { r = v; }, close: () => db.close() };
}

export const jidOf = (phone: string) => `${phone}@s.whatsapp.net`;
export const msg = (session: string, phone: string, text: string, extra: Partial<InboundMessage> = {}): InboundMessage =>
  ({ session, jid: jidOf(phone), phone, pushName: "Cliente " + phone.slice(-4), text, hasMedia: false, ...extra });

/** Mensagens pendentes na fila para um destinatário. */
export async function outboxFor(db: Db, session: string, jid: string) {
  return db.query<{ id: number; kind: string; payload: any; status: string; dedupe_key: string | null; not_before: Date }>(
    "SELECT id, kind, payload, status, dedupe_key, not_before FROM outbox WHERE session = $1 AND jid = $2 ORDER BY id", [session, jid]);
}
export const lastText = async (db: Db, session: string, jid: string) => {
  const rows = (await outboxFor(db, session, jid)).filter((r) => r.kind === "text" || r.kind === "image");
  const r = rows[rows.length - 1];
  return r ? (r.payload.text ?? r.payload.caption ?? "") as string : "";
};

/** Cria lojista + loja ativa com Mercado Pago configurado. */
export async function seedStore(ctx: AppCtx, opts: { phone?: string; days?: number; mpToken?: string | null } = {}) {
  const { touchPlatformUser, createStore, extendStore } = await import("../src/platform/platform.js");
  const phone = opts.phone ?? "5535911110000";
  await touchPlatformUser(ctx, ctx.db, { jid: jidOf(phone), phone, name: "Lojista" });
  const s = await createStore(ctx, ctx.db, phone, "Loja Teste");
  if (opts.days !== 0) await extendStore(ctx.db, s.id, opts.days ?? 30, ctx.clock.now());
  const token = opts.mpToken === undefined ? "APP_USR-lojista-token" : opts.mpToken;
  if (token) await ctx.db.query("UPDATE stores SET mp_token_enc = $2 WHERE id = $1", [s.id, ctx.crypto.encrypt(token)]);
  return { storeId: s.id, ownerPhone: phone, hookKey: s.hook_key, token };
}

export async function seedProduct(ctx: AppCtx, storeId: string, p: { name?: string; price?: number; type?: string; stock?: string[]; content?: string; group?: string; days?: number | null }) {
  const r = (await ctx.db.query<{ id: number }>(
    "INSERT INTO products (store_id, name, price_cents, type, fixed_content_enc, group_jid, access_days, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id",
    [storeId, p.name ?? "Conta Premium", p.price ?? 1000, p.type ?? "estoque", p.content ? ctx.crypto.encrypt(p.content) : null, p.group ?? null, p.days ?? null, ctx.clock.now()]))[0];
  if (p.stock?.length) {
    const { addStock } = await import("../src/store/catalog.js");
    await addStock(ctx.db, ctx.crypto, storeId, r.id, p.stock.join("\n"), ctx.clock.now());
  }
  return r.id;
}
