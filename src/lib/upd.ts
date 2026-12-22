import type { Prisma } from "@prisma/client";
import { prisma } from "./db";
import { aveldentProductLink, exactProductUrl, purchaseNameKey, sameAveldentProduct } from "./aveldent-products";
import { parseSupplierDoc, type PdfItem, type Upd } from "./upd-parse";

/** Достаём текст с координатами из PDF (на сервере) */
export async function readUpdPdf(data: Uint8Array): Promise<Upd> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({ data, useSystemFonts: true });
  const doc = await task.promise;
  const items: PdfItem[] = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const tc = await (await doc.getPage(p)).getTextContent();
    for (const it of tc.items as { str?: string; transform?: number[]; width?: number }[]) {
      if (it.str && it.str.trim() && it.transform) items.push({ page: p, x: it.transform[4], y: it.transform[5], w: it.width ?? 0, str: it.str });
    }
  }
  await task.destroy();
  return parseSupplierDoc(items);
}

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[«»"'(),.:;]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 2 || /\d/.test(w));

/** Похожесть названий: общие слова, с весом для кодов вроде 720/9 */
export function nameScore(a: string, b: string) {
  const A = new Set(norm(a));
  const B = new Set(norm(b));
  if (!A.size || !B.size) return 0;
  let common = 0;
  for (const w of A) if (B.has(w)) common += /\d/.test(w) ? 2 : 1;
  return common / Math.min(A.size, B.size);
}

export const sellerName = (seller: string | null) => (seller && /робус/i.test(seller) ? "Авельдент" : (seller ?? "").replace(/^ООО\s*/i, "").replace(/["«»„“”]/g, "").trim() || "Поставщик");

export const isAveldent = (name: string) => name.toLowerCase() === "авельдент";

export const aveldentSearch = (name: string) =>
  `https://aveldent.ru/index.php?route=product/search&search=${encodeURIComponent(name.replace(/\([^)]*\)/g, " ").replace(/^[\d.\-]+\s+/, "").trim().split(/\s+/).slice(0, 4).join(" ").trim())}`;

export type UpdPreviewRow = {
  n: number; name: string; unit: string; qty: number; price: number; sum: number;
  matchId: string | null; matchName: string | null; dup: boolean; dupInfo: string | null; addQty: boolean; productUrl: string | null;
};

/** Ключ документа: у заказа — «З-номер», у УПД — его номер */
export const docKey = (u: Pick<Upd, "kind" | "number">) => (u.number ? (u.kind === "order" ? `З-${u.number}` : u.number) : null);

/** Уже загружали? Тот же документ — или заказ и УПД к нему (один и тот же номер заказа) */
export async function findImported(u: Pick<Upd, "kind" | "number" | "order">, db: Pick<Prisma.TransactionClient, "updImport"> = prisma) {
  const key = docKey(u);
  const or = [...(key ? [{ number: key }] : []), ...(u.order ? [{ orderNumber: u.order }] : [])];
  return or.length ? db.updImport.findFirst({ where: { OR: or } }) : null;
}

/** Сопоставляем строки УПД со складом и ищем, не внесено ли это уже */
export async function previewUpd(upd: Upd) {
  const [items, already] = await Promise.all([
    prisma.inventoryItem.findMany({ where: { archivedAt: null }, select: { id: true, name: true, createdAt: true, url: true }, orderBy: { name: "asc" } }),
    findImported(upd),
  ]);
  const date = upd.date ? new Date(`${upd.date}T12:00:00`) : new Date();
  const rows: UpdPreviewRow[] = [];
  for (const r of upd.rows) {
    const productUrl = isAveldent(sellerName(upd.seller)) ? aveldentProductLink(r.name) : null;
    const verifiedLink = exactProductUrl(productUrl);
    const key = purchaseNameKey(r.name);
    const matches = items.filter((it) => {
      const storedLink = exactProductUrl(it.url);
      if (verifiedLink && storedLink?.hostname === "aveldent.ru") {
        return sameAveldentProduct(verifiedLink, storedLink);
      }
      return purchaseNameKey(it.name) === key;
    });
    const match = matches.length === 1 ? matches[0] : null;
    // уже есть покупка этой позиции рядом по дате (любое количество, в т.ч. внесённая вручную) — похоже на дубль
    const near = match
      ? await prisma.purchase.findFirst({
          where: { itemId: match.id, quantity: { gt: 0 }, date: { gte: new Date(date.getTime() - 10 * 86400000), lte: new Date(date.getTime() + 10 * 86400000) } },
          orderBy: { date: "asc" },
        })
      : null;
    const dup = !!near;
    const dupInfo = near
      ? `уже есть покупка ${near.date.toLocaleDateString("ru-RU")} — ${near.quantity} × ${near.price} ₽${/^(Заказ|УПД)/.test(near.comment ?? "") ? ` (${near.comment})` : /^(Озон|Wildberries)/.test(near.comment ?? "") ? " (Озон)" : " (внесено вручную)"}`
      : null;
    // позиция заведена на склад уже после покупки (из описи) — её количество, скорее всего, уже учтено
    const countedAlready = match ? match.createdAt.getTime() > date.getTime() : false;
    rows.push({ ...r, productUrl, matchId: match?.id ?? null, matchName: match?.name ?? null, dup, dupInfo, addQty: !dup && !countedAlready });
  }
  return { upd, already: !!already, alreadyWhat: already ? (already.number.startsWith("З-") ? `заказ № ${already.number.slice(2)}` : `УПД № ${already.number}`) : null, rows, items: items.map((i) => ({ id: i.id, name: i.name })) };
}
