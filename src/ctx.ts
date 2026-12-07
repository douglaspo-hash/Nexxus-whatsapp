import type { Config } from "./config.js";
import type { Db } from "./db/db.js";
import type { Crypto } from "./lib/crypto.js";
import type { Clock } from "./lib/clock.js";
import type { MpClient } from "./payments/mercadopago.js";
import type { AiProvider } from "./ai.js";
import type { Logger } from "pino";

/** Acesso às conexões ativas do WhatsApp (preenchido pelo gerenciador de sessões). */
export interface WaRegistry {
  get(session: string): import("./wa/transport.js").WaTransport | undefined;
  start?(session: string): Promise<void>;
  logout?(session: string): Promise<void>;
  qr?(session: string): string | null;
  refreshGroups?(session: string): Promise<void>;
  /** Fecha o socket e conecta de novo usando a sessão salva (sem pedir QR). */
  restart?(session: string): Promise<void>;
  /** Situação de cada sessão conhecida (painel/saúde). */
  status?(): SessionInfo[];
}

export interface SessionInfo {
  session: string;
  running: boolean;
  connected: boolean;
  waitingQr: boolean;
  retries: number;
  downSince: Date | null;
  lastError: string | null;
}

export interface AppCtx {
  db: Db;
  crypto: Crypto;
  clock: Clock;
  mp: MpClient;
  config: Config;
  ai: AiProvider;
  wa: WaRegistry;
  log: Pick<Logger, "info" | "warn" | "error" | "debug">;
  /** Gerador aleatório (substituível nos testes) — retorna [0,1) */
  random: () => number;
}

export const CENTRAL = "central";
