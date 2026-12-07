import { createHmac } from "node:crypto";
import { mpDate } from "../lib/format.js";
import { safeEqualHex } from "../lib/crypto.js";
import { withRetry, type RetryOpts } from "../db/retry.js";

/** Erro HTTP do Mercado Pago (status guardado para decidir se repete). */
class MpHttpError extends Error { constructor(msg: string, readonly status: number) { super(msg); } }
/** Repete só o que é seguro: falha de rede/timeout, 429 e 5xx. 4xx (token inválido, dados errados) não repete. */
export const mpRetryable = (e: unknown) => (e instanceof MpHttpError ? e.status === 429 || e.status >= 500 : true);

export interface PixRequest {
  amountCents: number;
  description: string;
  externalReference: string;
  notificationUrl: string;
  expiresAt: Date;
  payerEmail: string;
  /** Mesma chave = mesmo pagamento (retentativas não geram Pix duplicado) */
  idempotencyKey: string;
}

export interface PixResult { id: string; qrCode: string; qrBase64: string }

export interface MpPayment {
  id: string;
  status: string;                    // approved | pending | rejected | cancelled | refunded ...
  transactionAmountCents: number;
  externalReference: string | null;
}

export interface MpClient {
  createPix(token: string, req: PixRequest): Promise<PixResult>;
  getPayment(token: string, id: string): Promise<MpPayment>;
  validateToken(token: string): Promise<boolean>;
}

const API = "https://api.mercadopago.com";

export class HttpMpClient implements MpClient {
  private retry: RetryOpts;
  constructor(private fetchFn: typeof fetch = fetch, retry: RetryOpts = {}) {
    this.retry = { retries: 3, baseMs: 800, maxMs: 6_000, ...retry, canRetry: mpRetryable };
  }

  /**
   * Cria o Pix. Retentativas reaproveitam o MESMO X-Idempotency-Key: o Mercado Pago devolve o mesmo pagamento,
   * então uma queda de rede no meio nunca gera dois Pix.
   */
  async createPix(token: string, req: PixRequest): Promise<PixResult> {
    return withRetry(() => this.createPixOnce(token, req), this.retry);
  }

  private async createPixOnce(token: string, req: PixRequest): Promise<PixResult> {
    const r = await this.fetchFn(`${API}/v1/payments`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "X-Idempotency-Key": req.idempotencyKey,
      },
      body: JSON.stringify({
        transaction_amount: Math.round(req.amountCents) / 100,
        description: req.description.slice(0, 100),
        payment_method_id: "pix",
        notification_url: req.notificationUrl,
        external_reference: req.externalReference,
        date_of_expiration: mpDate(req.expiresAt),
        payer: { email: req.payerEmail },
      }),
      signal: AbortSignal.timeout(20_000),
    });
    const j: any = await r.json().catch(() => ({}));
    const t = j?.point_of_interaction?.transaction_data;
    if (!r.ok || !j?.id || !t?.qr_code) {
      throw new MpHttpError(`Mercado Pago recusou o Pix (HTTP ${r.status}): ${j?.message || j?.error || "sem detalhes"}`, r.ok ? 502 : r.status);
    }
    return { id: String(j.id), qrCode: t.qr_code, qrBase64: t.qr_code_base64 };
  }

  async getPayment(token: string, id: string): Promise<MpPayment> {
    return withRetry(() => this.getPaymentOnce(token, id), this.retry);
  }

  private async getPaymentOnce(token: string, id: string): Promise<MpPayment> {
    const r = await this.fetchFn(`${API}/v1/payments/${encodeURIComponent(id)}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15_000),
    });
    const j: any = await r.json().catch(() => ({}));
    if (!r.ok) throw new MpHttpError(`Falha ao consultar pagamento ${id} (HTTP ${r.status})`, r.status);
    return {
      id: String(j.id),
      status: String(j.status),
      transactionAmountCents: Math.round(Number(j.transaction_amount) * 100),
      externalReference: j.external_reference ?? null,
    };
  }

  async validateToken(token: string): Promise<boolean> {
    const r = await this.fetchFn(`${API}/users/me`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) });
    return r.ok;
  }
}

/**
 * Valida o cabeçalho x-signature do Mercado Pago.
 * Manifesto oficial: "id:{data.id};request-id:{x-request-id};ts:{ts};"
 * (partes ausentes são omitidas; data.id em minúsculas se for alfanumérico).
 */
export function verifyMpSignature(input: {
  secret: string;
  xSignature: string | undefined;
  xRequestId: string | undefined;
  dataId: string | undefined;
  nowMs?: number;
  toleranceSec?: number;          // 0 = não checa idade
}): boolean {
  if (!input.secret || !input.xSignature) return false;
  let ts = "";
  let v1 = "";
  for (const part of input.xSignature.split(",")) {
    const [k, v] = part.split("=").map((s) => s?.trim());
    if (k === "ts") ts = v ?? "";
    if (k === "v1") v1 = v ?? "";
  }
  if (!ts || !/^[0-9a-f]{64}$/i.test(v1)) return false;
  let manifest = "";
  if (input.dataId) {
    const id = /^[a-z0-9]+$/i.test(input.dataId) ? input.dataId.toLowerCase() : input.dataId;
    manifest += `id:${id};`;
  }
  if (input.xRequestId) manifest += `request-id:${input.xRequestId};`;
  manifest += `ts:${ts};`;
  const expected = createHmac("sha256", input.secret).update(manifest).digest("hex");
  if (!safeEqualHex(expected, v1.toLowerCase())) return false;
  if (input.toleranceSec && input.nowMs) {
    const tsMs = ts.length > 10 ? Number(ts) : Number(ts) * 1000;
    if (Math.abs(input.nowMs - tsMs) > input.toleranceSec * 1000) return false;
  }
  return true;
}

/** Usado nos testes para gerar uma assinatura válida. */
export function signMpManifest(secret: string, dataId: string, requestId: string, ts: string): string {
  const id = /^[a-z0-9]+$/i.test(dataId) ? dataId.toLowerCase() : dataId;
  const v1 = createHmac("sha256", secret).update(`id:${id};request-id:${requestId};ts:${ts};`).digest("hex");
  return `ts=${ts},v1=${v1}`;
}
