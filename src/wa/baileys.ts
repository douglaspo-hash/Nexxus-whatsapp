import makeWASocket, { Browsers, DisconnectReason, fetchLatestBaileysVersion, makeCacheableSignalKeyStore, type WASocket, type WAMessage } from "@whiskeysockets/baileys";
import type { Logger } from "pino";
import type { InboundMessage, WaTransport } from "./transport.js";
import { onlyDigits } from "../lib/format.js";

/** Implementação do transporte com Baileys (API NÃO oficial do WhatsApp). */
export class BaileysTransport implements WaTransport {
  constructor(public sock: WASocket, private isOpen: () => boolean) {}
  get connected() { return this.isOpen(); }
  async sendText(jid: string, text: string) { await this.sock.sendMessage(jid, { text }); }
  async sendImage(jid: string, data: Buffer, mime: string, caption?: string) { await this.sock.sendMessage(jid, { image: data, mimetype: mime, caption }); }
  async sendDocument(jid: string, data: Buffer, mime: string, fileName: string, caption?: string) { await this.sock.sendMessage(jid, { document: data, mimetype: mime, fileName, caption }); }
  async typing(jid: string, on: boolean) { await this.sock.sendPresenceUpdate(on ? "composing" : "paused", jid); }
  async groupAdd(group: string, participant: string) {
    const r = await this.sock.groupParticipantsUpdate(group, [participant], "add");
    return String(r?.[0]?.status ?? "500");
  }
  async groupRemove(group: string, participant: string) {
    const r = await this.sock.groupParticipantsUpdate(group, [participant], "remove");
    return String(r?.[0]?.status ?? "500");
  }
  async groupInviteCode(group: string) { return (await this.sock.groupInviteCode(group)) ?? null; }
  async listGroups() {
    const all = await this.sock.groupFetchAllParticipating();
    const me = this.sock.user?.id ? onlyDigits(this.sock.user.id.split(":")[0]) : "";
    const meLid = this.sock.user?.lid ? this.sock.user.lid.split(":")[0] : "";
    return Object.values(all).map((g) => {
      const mine = g.participants.find((p) => onlyDigits(String(p.id).split(":")[0].split("@")[0]) === me || (meLid && String(p.id).startsWith(meLid)) || (p as any).phoneNumber?.startsWith(me));
      return { jid: g.id, subject: g.subject, isAdmin: !!mine?.admin };
    });
  }
}

export interface ConnectHandlers {
  onQr(qr: string): void;
  onOpen(phone: string): void;
  /** loggedOut = sessão encerrada pelo celular (precisa novo QR) */
  onClose(loggedOut: boolean, reason?: string): void;
  onMessage(m: InboundMessage): void;
}

/** Extrai texto/mídia de uma mensagem privada recebida. Ignora grupos, status, mensagens próprias. */
export function parseInbound(session: string, m: WAMessage): InboundMessage | null {
  const jid = m.key.remoteJid;
  if (!jid || m.key.fromMe) return null;
  if (jid.endsWith("@g.us") || jid === "status@broadcast" || jid.endsWith("@newsletter") || jid.endsWith("@broadcast")) return null;
  const msg = m.message;
  if (!msg) return null;
  const text = msg.conversation || msg.extendedTextMessage?.text || msg.imageMessage?.caption || msg.documentMessage?.caption ||
    msg.buttonsResponseMessage?.selectedButtonId || msg.listResponseMessage?.singleSelectReply?.selectedRowId || "";
  const hasMedia = !!(msg.imageMessage || msg.documentMessage || msg.videoMessage);
  const pnJid = [jid, m.key.remoteJidAlt].find((j) => j?.endsWith("@s.whatsapp.net"));
  return { session, jid, phone: pnJid ? onlyDigits(pnJid.split("@")[0]) : null, pushName: m.pushName ?? null, text: String(text), hasMedia };
}

export async function connectBaileys(session: string, auth: { state: any; saveCreds: () => Promise<void> }, logger: Logger, h: ConnectHandlers) {
  const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined as any }));
  let open = false;
  const sock = makeWASocket({
    ...(version ? { version } : {}),
    auth: { creds: auth.state.creds, keys: makeCacheableSignalKeyStore(auth.state.keys, logger as any) },
    logger: logger as any,
    browser: Browsers.ubuntu("Chrome"),
    markOnlineOnConnect: false,
    syncFullHistory: false,
  });
  sock.ev.on("creds.update", auth.saveCreds);
  sock.ev.on("connection.update", (u) => {
    if (u.qr) h.onQr(u.qr);
    if (u.connection === "open") { open = true; h.onOpen(onlyDigits((sock.user?.id ?? "").split(":")[0].split("@")[0])); }
    if (u.connection === "close") {
      open = false;
      const err = u.lastDisconnect?.error as any;
      const code = err?.output?.statusCode;
      h.onClose(code === DisconnectReason.loggedOut, `${code ?? "?"} ${err?.message ?? ""}`.trim());
    }
  });
  sock.ev.on("messages.upsert", ({ messages, type }) => {
    if (type !== "notify") return;
    for (const m of messages) {
      // mensagem malformada nunca derruba o socket
      try { const p = parseInbound(session, m); if (p) h.onMessage(p); } catch (e) { logger.warn({ err: String(e) }, "mensagem ignorada (formato inesperado)"); }
    }
  });
  return new BaileysTransport(sock, () => open);
}
