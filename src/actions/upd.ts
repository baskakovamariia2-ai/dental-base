"use server";

import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/db";
import { requireUser } from "@/lib/auth";
import { guessCategory } from "@/lib/inventory-category";
import { lockPurchaseItem, savePreviousPrice } from "@/lib/inventory-purchase";
import { aveldentProductLink, exactProductUrl } from "@/lib/aveldent-products";
import { docKey, findImported, isAveldent, sellerName } from "@/lib/upd";

type ImportRow = { n: number; name: string; unit: string; qty: number; price: number; sum?: number; target: string; addQty: boolean; productUrl?: string }; // target: id позиции | "new" | "skip"
type ImportPayload = { priceOnly?: boolean; kind?: "upd" | "order"; number: string | null; order?: string | null; date: string | null; seller: string | null; total: number | null; rows: ImportRow[] };

/** Записать УПД: покупки (для «Трат»), остатки на складе, новые позиции со ссылкой на поиск */
export async function importUpd(json: string): Promise<{ ok: boolean; message: string }> {
  await requireUser();
  let p: ImportPayload;
  try {
    p = JSON.parse(json);
  } catch {
    return { ok: false, message: "Ошибка данных" };
  }
  const kind = p.kind === "order" ? "order" : "upd";
  const number = (docKey({ kind, number: p.number }) ?? "").slice(0, 50);
  const order = (p.order ?? "").slice(0, 50) || null;
  const seller = (p.seller ?? "").slice(0, 200);
  if (!number) return { ok: false, message: "Не удалось прочитать номер документа. Проверьте PDF перед записью." };
  const date = p.date && /^\d{4}-\d{2}-\d{2}$/.test(p.date) ? new Date(`${p.date}T12:00:00`) : new Date();
  const sName = sellerName(p.seller);
  const aveldent = isAveldent(sName);
  const documentRows = p.rows ?? [];
  if (p.total !== null && Math.abs(documentRows.reduce((sum, r) => sum + (r.sum ?? r.qty * r.price), 0) - p.total) > 0.02) {
    return { ok: false, message: "Сумма строк не совпала с итогом УПД. Проверьте документ перед записью." };
  }
  const rows = documentRows.filter((r) => r.target !== "skip" && r.qty > 0 && r.name);
  if (!rows.length || rows.some((r) => !r.target || r.target === "pending")) {
    return { ok: false, message: "Выберите карточку для каждой строки или отметьте «Пропустить»." };
  }
  if (rows.some((r) => r.productUrl?.trim() && !exactProductUrl(r.productUrl))) {
    return { ok: false, message: "Проверьте ссылки: нужна страница товара, а не страница поиска." };
  }
  let added = 0;
  let created = 0;
  const saved = await prisma.$transaction(async (tx) => {
    if (await findImported({ kind, number: p.number, order }, tx)) return false;
    const supplier = await tx.supplier.upsert({
      where: { name: sName },
      create: { name: sName, url: aveldent ? "https://aveldent.ru" : null },
      update: {},
    });
    for (const r of rows) {
      const price = Math.round(r.price || 0);
      const enteredUrl = exactProductUrl(r.productUrl)?.href;
      const url = enteredUrl ?? (aveldent ? aveldentProductLink(r.name) : null);
      let itemId = r.target;
      if (p.priceOnly && r.target === "new") continue; // история цен — только для товаров, которые уже есть на складе
      if (r.target === "new") {
        const item = await tx.inventoryItem.create({
          data: {
            name: r.name.slice(0, 200),
            unit: /упак/i.test(r.unit) ? "упак." : "шт.",
            category: guessCategory(r.name),
            quantity: 0,
            currentPrice: price,
            supplierId: supplier.id,
            url,
          },
        });
        itemId = item.id;
        created++;
      }
      const item = await lockPurchaseItem(tx, itemId);
      if (!item) throw new Error("Выбранная карточка больше не на складе");
      const updatePrice = !item.lastPurchaseDate || item.lastPurchaseDate <= date;
      if (updatePrice) await savePreviousPrice(tx, item, date, price);
      const priceOnly = !!p.priceOnly;
      const stockAdded = !priceOnly && (r.addQty || r.target === "new");
      await tx.purchase.create({ data: { itemId, date, quantity: r.qty, price, total: Math.round((r as ImportRow & { sum?: number }).sum ?? r.qty * (r.price || 0)), stockAdded, priceOnly, supplierId: supplier.id, comment: p.number ? (kind === "order" ? `Заказ № ${p.number}` : `УПД № ${p.number}`) : "Документ" } });
      await tx.inventoryItem.update({
        where: { id: itemId },
        data: {
          ...(stockAdded ? { quantity: { increment: r.qty }, ...(item.countable ? {} : { level: "PLENTY" as const }) } : {}),
          lastPurchaseDate: !item.lastPurchaseDate || item.lastPurchaseDate < date ? date : item.lastPurchaseDate,
          // цену «сейчас» меняем, только если этот документ не старее последней покупки
          ...(updatePrice ? { lastPurchasePrice: price, currentPrice: price } : {}),
          supplierId: item.supplierId ?? supplier.id,
          // Заполняем прямую ссылку из справочника или ссылку, введённую при импорте.
          ...(url && (enteredUrl || !exactProductUrl(item.url)) ? { url } : {}),
        },
      });
      added++;
    }
    if (number) {
      await tx.updImport.create({ data: { number, seller, date, total: Math.round(p.total ?? 0), rows: added, orderNumber: order } });
    }
    return true;
  }, { isolationLevel: "Serializable" });
  if (!saved) return { ok: false, message: `Документ или заказ № ${order ?? p.number} уже записан.` };
  revalidatePath("/inventory");
  revalidatePath("/inventory/[id]", "page");
  revalidatePath("/expenses");
  return {
    ok: true,
    message: p.priceOnly
      ? `Записана история цен: ${added} поз. В «Траты» и на склад не попало.`
      : `Записано позиций: ${added}${created ? `, новых на складе: ${created}` : ""}. Покупки — в «Тратах».`,
  };
}

/**
 * Отменить загрузку документа: убрать его покупки из «Трат», вернуть остатки и цены, забыть документ —
 * чтобы загрузить его заново (например, если в первый раз что-то прочиталось не так).
 */
export async function undoUpdImport(id: string) {
  await requireUser();
  const imp = await prisma.updImport.findUnique({ where: { id } });
  if (!imp) return;
  const label = imp.number.startsWith("З-") ? `Заказ № ${imp.number.slice(2)}` : `УПД № ${imp.number}`;
  const purchases = await prisma.purchase.findMany({ where: { comment: label }, include: { item: true } });
  await prisma.$transaction(async (tx) => {
    for (const p of purchases) {
      await tx.purchase.delete({ where: { id: p.id } });
      const item = await tx.inventoryItem.findUnique({ where: { id: p.itemId } });
      if (!item) continue;
      const last = await tx.purchase.findFirst({ where: { itemId: p.itemId }, orderBy: [{ date: "desc" }, { createdAt: "desc" }] });
      await tx.inventoryItem.update({
        where: { id: p.itemId },
        data: {
          ...(p.stockAdded ? { quantity: Math.max(0, item.quantity - p.quantity) } : {}),
          ...(last ? { currentPrice: last.price, lastPurchasePrice: last.price, lastPurchaseDate: last.date } : {}),
        },
      });
    }
    await tx.updImport.delete({ where: { id } });
  });
  revalidatePath("/inventory");
  revalidatePath("/inventory/upd");
  revalidatePath("/expenses");
}
