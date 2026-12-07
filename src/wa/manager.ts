import type { Logger } from "pino";
import type { AppCtx, SessionInfo, WaRegistry } from "../ctx.js";
import { CENTRAL } from "../ctx.js";
import type { WaTransport } from "./transport.js";
import { usePgAuthState } from "./auth-state.js";
import { connectBaileys } from "./baileys.js";
import { processOne, realSleep } from "./sender.js";
import { routeInbound } from "../bot/router.js";
import { sendText } from "../outbox.js";
import { T } from "../bot/texts.js";
import { logActivity } from "../activity.js";
import { recordError } from "../errors.js";
import { backoffDelay } from "../db/retry.js";

interface Sess {
  transport?: WaTransport; qr?: string; running: boolean; retries: number;
  timer?: NodeJS.Timeout; groupsTimer?: NodeJS.Timeout;
  /** já abriu alguma vez (ou tem sessão salva): só esses contam para watchdog/alerta */
  expected: boolean;
  downSince: Date | null; alerted: boolean; lastError: string | null; connecting: boolean;
  /** horário da próxima reconexão agendada (null = nenhuma) */
  reconnectAt: number | null;
  /** incrementa a cada conexão nova: eventos de sockets antigos são ignorados */
  gen: number;
}

/** Espera até reconectar: 2 s, 4 s, 8 s… até 2 min, com jitter (50–100%) para as sessões não voltarem todas juntas. */
export const reconnectDelayMs = (retries: number, rnd: number) => backoffDelay(Math.max(0, retries - 1), 2_000, 120_000, rnd);
/** Depois de quanto tempo fora do ar o dono é avisado. */
export const DOWN_ALERT_MS = 5 * 60_000;

/**
 * Gerencia uma conexão por número: o central e uma por loja.
 *  - queda temporária → reconecta sozinho com backoff exponencial + jitter;
 *  - sessão encerrada pelo celular (loggedOut) → apaga a sessão, avisa e espera novo QR;
 *  - watchdog de 1 em 1 minuto religa sessões paradas e avisa o dono após 5 min fora.
 */
export class SessionManager implements WaRegistry {
  private sessions = new Map<string, Sess>();
  private watchdogTimer?: NodeJS.Timeout;
  constructor(private ctx: AppCtx, private logger: Logger) {}

  get(session: string) { return this.sessions.get(session)?.transport; }
  qr(session: string) { return this.sessions.get(session)?.qr ?? null; }
  isRunning(session: string) { return !!this.sessions.get(session)?.running; }

  status(): SessionInfo[] {
    return [...this.sessions.entries()].map(([session, s]) => ({
      session, running: s.running, connected: !!s.transport?.connected, waitingQr: !!s.qr, retries: s.retries,
      downSince: s.downSince, lastError: s.lastError,
    }));
  }

  /** Restaura do Postgres: central + todas as lojas que têm sessão salva. */
  async startAll() {
    await this.start(CENTRAL);
    const rows = await this.ctx.db.query<{ session: string }>("SELECT DISTINCT session FROM wa_auth WHERE session <> $1 AND k = 'creds'", [CENTRAL]);
    for (const r of rows) await this.start(r.session).catch((e) => recordError(this.ctx, "wa:start", e, r.session));
  }

  async start(session: string) {
    const existing = this.sessions.get(session);
    if (existing?.running) return;
    const hasCreds = !!(await this.ctx.db.one("SELECT 1 FROM wa_auth WHERE session = $1 AND k = 'creds'", [session]));
    const s: Sess = existing ?? { running: true, retries: 0, expected: hasCreds, downSince: null, alerted: false, lastError: null, connecting: false, gen: 0, reconnectAt: null };
    s.running = true; s.retries = 0;
    s.expected = s.expected || hasCreds;
    this.sessions.set(session, s);
    await this.connect(session, s);
    this.senderLoop(session, s);
  }

  async restart(session: string) {
    const s = this.sessions.get(session);
    if (!s || !s.running) return this.start(session);
    clearTimeout(s.timer);
    this.closeSocket(s);
    await this.connect(session, s);
  }

  private closeSocket(s: Sess) {
    s.gen++;
    try { (s.transport as any)?.sock?.end?.(undefined); } catch { /* já fechado */ }
    s.transport = undefined;
  }

  private async setStatus(session: string, status: string, phone?: string | null) {
    if (session === CENTRAL) return;
    await this.ctx.db.query("UPDATE stores SET wa_status = $2, wa_status_at = $3, wa_phone = COALESCE($4, wa_phone) WHERE id = $1", [session, status, this.ctx.clock.now(), phone ?? null]);
  }

  private async notifyStoreOwner(session: string, text: string, dedupe?: string) {
    const o = await this.ctx.db.one<{ jid: string }>("SELECT u.jid FROM stores s JOIN platform_users u ON u.phone = s.owner_phone WHERE s.id = $1", [session]);
    if (o) await sendText(this.ctx, this.ctx.db, CENTRAL, o.jid, text, dedupe);
  }

  /** Dono da plataforma (pelo número central; se o central estiver fora, a mensagem espera na fila). */
  private async notifyPlatformOwner(text: string, dedupe?: string) {
    const o = await this.ctx.db.one<{ jid: string }>("SELECT jid FROM platform_users WHERE phone = $1", [this.ctx.config.ownerPhone]);
    if (o) await sendText(this.ctx, this.ctx.db, CENTRAL, o.jid, text, dedupe);
  }

  private scheduleReconnect(session: string, s: Sess) {
    clearTimeout(s.timer);
    s.retries++;
    const wait = reconnectDelayMs(s.retries, this.ctx.random());
    s.reconnectAt = Date.now() + wait;
    s.timer = setTimeout(() => {
      s.reconnectAt = null; this.connect(session, s).catch((e) => recordError(this.ctx, "wa:reconectar", e, session)); }, wait);
    s.timer.unref?.();
  }

  private async connect(session: string, s: Sess) {
    if (!s.running || s.connecting) return;
    s.connecting = true;
    s.reconnectAt = null; clearTimeout(s.timer);
    const gen = ++s.gen;
    const log = this.logger.child({ session });
    const storeName = async () => (await this.ctx.db.one<{ name: string }>("SELECT name FROM stores WHERE id = $1", [session]))?.name ?? session;
    const safe = (name: string, fn: () => Promise<void>) => () => {
      if (gen !== s.gen) return; // evento de um socket antigo
      fn().catch((e) => recordError(this.ctx, `wa:${name}`, e, session));
    };
    try {
      const auth = await usePgAuthState(this.ctx.db, this.ctx.crypto, session);
      s.transport = await connectBaileys(session, auth, log, {
        onQr: (qr) => safe("qr", async () => {
          s.qr = qr;
          await this.setStatus(session, "aguardando_qr");
          if (session === CENTRAL) log.info("QR Code do número CENTRAL disponível no Painel do Dono → Conectar número");
        })(),
        onOpen: (phone) => safe("open", async () => {
          s.qr = undefined; s.retries = 0; s.expected = true; s.lastError = null;
          const wasDown = s.downSince; s.downSince = null;
          if (s.alerted) {
            s.alerted = false;
            await this.notifyPlatformOwner(`✅ Sessão *${session}* voltou ao ar.`).catch(() => {});
          }
          if (session === CENTRAL) {
            await this.ctx.db.query("INSERT INTO settings (k, v) VALUES ('central_phone', $1) ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v", [phone]);
            log.info({ phone, wasDown: !!wasDown }, "número central conectado");
          } else {
            const prev = await this.ctx.db.one<{ wa_status: string }>("SELECT wa_status FROM stores WHERE id = $1", [session]);
            await this.setStatus(session, "conectado", phone);
            if (prev?.wa_status !== "conectado" && prev?.wa_status !== "caiu") {
              await logActivity(this.ctx.db, this.ctx.clock.now(), session, "sistema", `WhatsApp conectado +${phone}`);
              await this.notifyStoreOwner(session, T.waConnected(await storeName(), phone));
            }
          }
          await this.refreshGroups(session).catch((e) => log.warn({ err: String(e) }, "falha ao listar grupos"));
          clearInterval(s.groupsTimer);
          s.groupsTimer = setInterval(() => this.refreshGroups(session).catch(() => {}), 30 * 60_000);
          s.groupsTimer.unref?.();
        })(),
        onClose: (loggedOut, reason) => safe("close", async () => {
          clearInterval(s.groupsTimer);
          s.transport = undefined;
          s.lastError = reason ?? null;
          if (!s.running) return;
          if (loggedOut) {
            // encerrada pelo celular: a sessão salva não serve mais → apaga e pede novo QR
            await auth.clear();
            s.running = false; s.expected = false; s.qr = undefined; s.downSince = null;
            await this.setStatus(session, "desconectado");
            await recordError(this.ctx, "wa:loggedOut", new Error("sessão encerrada pelo celular; escaneie um novo QR Code"), session);
            if (session === CENTRAL) {
              await this.notifyPlatformOwner("📵 O número CENTRAL foi desconectado pelo celular. Abra o Painel do Dono → Conectar número e escaneie o novo QR Code.", `central-logout:${Date.now()}`).catch(() => {});
            } else {
              await this.notifyStoreOwner(session, T.waLoggedOut(await storeName()));
            }
            return;
          }
          if (!s.expected) {
            // nunca conectou (esperando QR): depois de 5 QR sem leitura, para e espera o pedido de um novo QR no painel
            if (s.retries >= 5) {
              s.running = false; s.qr = undefined; s.retries = 0;
              await this.setStatus(session, "desconectado");
              return;
            }
            this.scheduleReconnect(session, s);
            return;
          }
          if (!s.downSince) s.downSince = this.ctx.clock.now();
          await this.setStatus(session, "caiu");
          if (session !== CENTRAL && s.retries === 3) {
            const hour = Math.floor(this.ctx.clock.now().getTime() / 3600_000);
            await this.notifyStoreOwner(session, T.waDown(await storeName()), `caiu:${session}:${hour}`);
          }
          this.scheduleReconnect(session, s);
        })(),
        onMessage: (m) => { routeInbound(this.ctx, m).catch((e) => recordError(this.ctx, "mensagem", e, session)); },
      });
    } catch (e) {
      s.lastError = String(e instanceof Error ? e.message : e);
      if (!s.downSince && s.expected) s.downSince = this.ctx.clock.now();
      await recordError(this.ctx, "wa:conectar", e, session);
      this.scheduleReconnect(session, s);
    } finally { s.connecting = false; }
  }

  /**
   * Watchdog (chamado a cada minuto): religa sessões esperadas que pararam,
   * reconecta sockets mortos sem reconexão agendada e avisa o dono após 5 min fora do ar.
   */
  async watchdog() {
    const now = this.ctx.clock.now();
    // sessões salvas no banco que não estão rodando (ex.: falha no boot)
    const saved = await this.ctx.db.query<{ session: string }>("SELECT DISTINCT session FROM wa_auth WHERE k = 'creds'");
    for (const r of saved) {
      const s = this.sessions.get(r.session);
      if (!s || (!s.running && s.expected)) await this.start(r.session).catch((e) => recordError(this.ctx, "wa:watchdog", e, r.session));
    }
    for (const [session, s] of this.sessions) {
      if (!s.running || !s.expected) continue;
      const up = !!s.transport?.connected;
      if (up) { s.downSince = null; continue; }
      if (!s.downSince) s.downSince = now;
      // sem reconexão em andamento nem agendada → força
      const pending = s.connecting || (s.reconnectAt !== null && s.reconnectAt > Date.now() - 60_000);
      if (!pending && now.getTime() - s.downSince.getTime() > 90_000) await this.restart(session).catch((e) => recordError(this.ctx, "wa:watchdog", e, session));
      if (!s.alerted && now.getTime() - s.downSince.getTime() >= DOWN_ALERT_MS) {
        s.alerted = true;
        const label = session === CENTRAL ? "o número CENTRAL" : `a loja ${(await this.ctx.db.one<{ name: string }>("SELECT name FROM stores WHERE id = $1", [session]))?.name ?? session}`;
        await recordError(this.ctx, "wa:fora-do-ar", new Error(`${label} está fora do ar há mais de 5 min (${s.lastError ?? "sem detalhe"})`), session);
        await this.notifyPlatformOwner(`🚨 ${label} está desconectado há mais de 5 minutos. Estou tentando reconectar sozinho. Veja o Painel do Dono → Saúde.`,
          `fora-do-ar:${session}:${s.downSince.toISOString()}`).catch(() => {});
      }
    }
  }

  startWatchdog(everyMs = 60_000) {
    clearInterval(this.watchdogTimer);
    this.watchdogTimer = setInterval(() => { this.watchdog().catch((e) => recordError(this.ctx, "wa:watchdog", e)); }, everyMs);
    this.watchdogTimer.unref?.();
  }

  private async senderLoop(session: string, s: Sess) {
    while (s.running) {
      try {
        const t = s.transport;
        const did = t ? await processOne(this.ctx, session, t) : false;
        if (!did) await realSleep(1500);
      } catch (e) {
        await recordError(this.ctx, "envio", e, session).catch(() => {});
        await realSleep(5000);
      }
    }
  }

  /** Atualiza a lista de grupos em que o número É membro (nunca entra em grupo sozinho). */
  async refreshGroups(session: string) {
    const t = this.get(session);
    if (!t?.connected) return;
    const gs = await t.listGroups();
    const now = this.ctx.clock.now();
    await this.ctx.db.tx(async (db) => {
      await db.query("UPDATE wa_groups SET is_member = false, updated_at = $2 WHERE session = $1", [session, now]);
      for (const g of gs) {
        // grupo novo: propaganda ligada nas lojas (os agendamentos já são explícitos); no CENTRAL o dono liga um a um
        await db.query(
          `INSERT INTO wa_groups (session, jid, subject, is_member, is_admin, updated_at, promo_enabled) VALUES ($1,$2,$3,true,$4,$5,$6)
           ON CONFLICT (session, jid) DO UPDATE SET subject = EXCLUDED.subject, is_member = true, is_admin = EXCLUDED.is_admin, updated_at = EXCLUDED.updated_at`,
          [session, g.jid, g.subject, g.isAdmin, now, session !== CENTRAL]);
      }
    });
  }

  /** Desconecta (trocar número / logout pelo painel) e apaga a sessão salva. */
  async logout(session: string) {
    const s = this.sessions.get(session);
    if (s) {
      s.running = false;
      clearTimeout(s.timer); clearInterval(s.groupsTimer);
      s.gen++;
      try { await (s.transport as any)?.sock?.logout?.(); } catch { /* já caiu */ }
      this.sessions.delete(session);
    }
    await this.ctx.db.query("DELETE FROM wa_auth WHERE session = $1", [session]);
    if (session === CENTRAL) await this.ctx.db.query("DELETE FROM settings WHERE k = 'central_phone'");
    await this.setStatus(session, "desconectado");
  }

  /** Desligamento suave: fecha os sockets SEM deslogar (a sessão continua salva no banco). */
  async stopAll() {
    clearInterval(this.watchdogTimer);
    for (const [, s] of this.sessions) {
      s.running = false; clearTimeout(s.timer); clearInterval(s.groupsTimer);
      this.closeSocket(s);
    }
  }
}

/** Registro vazio (testes / quando o WhatsApp está desligado). */
export class StaticRegistry implements WaRegistry {
  constructor(private map: Map<string, WaTransport> = new Map()) {}
  get(s: string) { return this.map.get(s); }
  set(s: string, t: WaTransport) { this.map.set(s, t); }
}
