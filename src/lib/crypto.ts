import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Criptografia simétrica AES-256-GCM para segredos guardados no banco
 * (token do Mercado Pago do lojista, sessão do WhatsApp, itens de estoque).
 * Formato: "enc:v1:" + base64(iv[12] | tag[16] | ciphertext)
 */
export class Crypto {
  private readonly key: Buffer;

  constructor(keyMaterial: string) {
    this.key = Crypto.parseKey(keyMaterial);
  }

  static parseKey(material: string): Buffer {
    const s = (material || "").trim();
    let buf: Buffer | null = null;
    if (/^[0-9a-fA-F]{64}$/.test(s)) buf = Buffer.from(s, "hex");
    else {
      const b = Buffer.from(s, "base64");
      if (b.length === 32) buf = b;
    }
    if (!buf || buf.length !== 32) {
      throw new Error("ENCRYPTION_KEY inválida: use 32 bytes em base64 (openssl rand -base64 32) ou 64 caracteres hex.");
    }
    return buf;
  }

  encrypt(plain: string): string {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.key, iv);
    const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
    const tag = c.getAuthTag();
    return "enc:v1:" + Buffer.concat([iv, tag, ct]).toString("base64");
  }

  decrypt(value: string): string {
    if (!value.startsWith("enc:v1:")) throw new Error("valor não criptografado");
    const raw = Buffer.from(value.slice(7), "base64");
    if (raw.length < 29) throw new Error("valor criptografado corrompido");
    const d = createDecipheriv("aes-256-gcm", this.key, raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8");
  }

  encryptNullable(plain: string | null | undefined): string | null {
    return plain ? this.encrypt(plain) : null;
  }
}

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export const randomToken = (bytes = 24) => randomBytes(bytes).toString("base64url");

const ALPHA = "abcdefghijkmnpqrstuvwxyz23456789";
export function shortId(n = 8): string {
  const b = randomBytes(n);
  let s = "";
  for (const x of b) s += ALPHA[x % ALPHA.length];
  return s;
}

export function safeEqualHex(a: string, b: string): boolean {
  const x = Buffer.from(a, "hex");
  const y = Buffer.from(b, "hex");
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}
