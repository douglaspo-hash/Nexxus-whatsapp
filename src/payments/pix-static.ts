/**
 * Pix "copia e cola" estático (BR Code / EMV) para o modo "Pix por chave"
 * com aprovação manual. Não depende de banco nem de Mercado Pago.
 */
const tlv = (id: string, value: string) => id + String(value.length).padStart(2, "0") + value;

export function crc16(payload: string): string {
  let crc = 0xffff;
  for (const ch of Buffer.from(payload, "utf8")) {
    crc ^= ch << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc.toString(16).toUpperCase().padStart(4, "0");
}

const ascii = (s: string, max: number) =>
  s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^A-Za-z0-9 .\-]/g, "").trim().slice(0, max).toUpperCase() || "NA";

export function normalizePixKey(key: string): string {
  const k = key.trim();
  if (/^\+?55\d{10,11}$/.test(k.replace(/[\s()-]/g, ""))) return "+" + k.replace(/\D/g, "");
  if (/^\d{3}\.?\d{3}\.?\d{3}-?\d{2}$/.test(k) || /^\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2}$/.test(k)) return k.replace(/\D/g, "");
  return k;
}

export function buildPixCopiaECola(input: { key: string; name: string; city: string; amountCents: number; txid: string }): string {
  const mai = tlv("00", "br.gov.bcb.pix") + tlv("01", normalizePixKey(input.key));
  const txid = input.txid.replace(/[^A-Za-z0-9]/g, "").slice(0, 25) || "***";
  let p = tlv("00", "01") + tlv("26", mai) + tlv("52", "0000") + tlv("53", "986") +
    tlv("54", (input.amountCents / 100).toFixed(2)) + tlv("58", "BR") +
    tlv("59", ascii(input.name, 25)) + tlv("60", ascii(input.city, 15)) + tlv("62", tlv("05", txid)) + "6304";
  return p + crc16(p);
}
