import type { Db } from "../db/db.js";
import type { Crypto } from "../lib/crypto.js";

export interface ProductRow {
  id: number; store_id: string; category_id: number | null; name: string; description: string | null; price_cents: number;
  type: "estoque" | "link" | "texto" | "arquivo" | "grupo"; fixed_content_enc: string | null; file_name: string | null; file_mime: string | null;
  photo_mime: string | null; group_jid: string | null; access_days: number | null; max_per_order: number; active: boolean;
  has_photo?: boolean; has_file?: boolean; available?: number;
}

const PRODUCT_COLS = `p.id, p.store_id, p.category_id, p.name, p.description, p.price_cents, p.type, p.fixed_content_enc, p.file_name, p.file_mime,
  p.photo_mime, p.group_jid, p.access_days, p.max_per_order, p.active, (p.photo IS NOT NULL) AS has_photo, (p.file_data IS NOT NULL) AS has_file,
  (SELECT COUNT(*) FROM stock_items s WHERE s.product_id = p.id AND s.order_id IS NULL) AS available`;

export async function listProducts(db: Db, storeId: string, opts: { categoryId?: number | null; onlyActive?: boolean; search?: string } = {}) {
  const params: unknown[] = [storeId];
  let where = "p.store_id = $1";
  if (opts.onlyActive) where += " AND p.active = true";
  if (opts.categoryId !== undefined) {
    if (opts.categoryId === null) where += " AND p.category_id IS NULL";
    else { params.push(opts.categoryId); where += ` AND p.category_id = $${params.length}`; }
  }
  if (opts.search) { params.push(`%${opts.search}%`); where += ` AND (p.name ILIKE $${params.length} OR p.description ILIKE $${params.length})`; }
  return db.query<ProductRow>(`SELECT ${PRODUCT_COLS} FROM products p WHERE ${where} ORDER BY p.name`, params);
}

export async function getProduct(db: Db, storeId: string, id: number) {
  return db.one<ProductRow>(`SELECT ${PRODUCT_COLS} FROM products p WHERE p.store_id = $1 AND p.id = $2`, [storeId, id]);
}

/** Quantas unidades podem ser vendidas agora (Infinity para link/texto/arquivo). */
export function availableQty(p: ProductRow): number {
  if (p.type === "estoque") return Number(p.available ?? 0);
  if (p.type === "grupo") return p.group_jid ? 1 : 0;
  if ((p.type === "link" || p.type === "texto") && !p.fixed_content_enc) return 0;
  if (p.type === "arquivo" && !p.has_file) return 0;
  return Infinity;
}

/** Máximo por pedido: estoque vende várias unidades; link/texto/arquivo/grupo é 1 por pedido (mesmo conteúdo). */
export function maxPerOrder(p: ProductRow): number {
  const a = availableQty(p);
  if (a <= 0) return 0;
  return p.type === "estoque" ? Math.min(p.max_per_order, a) : 1;
}

export function stockLabel(p: ProductRow): string {
  const n = availableQty(p);
  if (n === 0) return "❌ esgotado";
  if (n === Infinity) return "✅ disponível";
  if (p.type === "grupo") return "✅ disponível";
  return `✅ ${n} em estoque`;
}

export async function listCategoriesWithCounts(db: Db, storeId: string) {
  return db.query<{ id: number | null; name: string; n: number }>(
    `SELECT c.id, c.name, COUNT(p.id) AS n FROM categories c JOIN products p ON p.category_id = c.id AND p.active = true
     WHERE c.store_id = $1 GROUP BY c.id, c.name, c.sort ORDER BY c.sort, c.name`, [storeId]);
}

/** Importa uma lista de estoque: uma linha = um item (conta, código, link). Itens vazios e repetidos na mesma lista são ignorados. */
export async function addStock(db: Db, crypto: Crypto, storeId: string, productId: number, rawList: string, now: Date): Promise<number> {
  const p = await db.one("SELECT id FROM products WHERE id = $1 AND store_id = $2 AND type = 'estoque'", [productId, storeId]);
  if (!p) throw new Error("produto de estoque não encontrado");
  const items = [...new Set(rawList.split(/\r?\n/).map((l) => l.trim()).filter(Boolean))];
  for (const it of items) {
    await db.query("INSERT INTO stock_items (store_id, product_id, content_enc, created_at) VALUES ($1,$2,$3,$4)", [storeId, productId, crypto.encrypt(it), now]);
  }
  return items.length;
}

/** Texto do catálogo para a IA (quando ligada). */
export async function catalogForAi(db: Db, storeId: string): Promise<string> {
  const ps = await listProducts(db, storeId, { onlyActive: true });
  return ps.map((p) => `- ${p.name} · R$ ${(p.price_cents / 100).toFixed(2)} · ${stockLabel(p)}${p.description ? ` · ${p.description}` : ""}`).join("\n");
}
