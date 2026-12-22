import type { InventoryItem, Prisma } from "@prisma/client";

export async function lockPurchaseItem(tx: Prisma.TransactionClient, id: string) {
  const [item] = await tx.$queryRaw<InventoryItem[]>`
    SELECT * FROM "InventoryItem" WHERE id = ${id} AND "archivedAt" IS NULL FOR UPDATE
  `;
  return item ?? null;
}

/** Сохраняет прежнюю цену из карточки, если её ещё нет в конце истории цен. */
export async function savePreviousPrice(tx: Prisma.TransactionClient, item: InventoryItem, date: Date, price: number) {
  const previousPrice = item.currentPrice ?? item.lastPurchasePrice;
  if (previousPrice === null || previousPrice === price) return;

  const latest = await tx.purchase.findFirst({
    where: { itemId: item.id, date: { lte: date } },
    orderBy: [{ date: "desc" }, { createdAt: "desc" }],
    select: { price: true },
  });
  if (latest?.price === previousPrice) return;

  const previousDate = item.lastPurchaseDate && item.lastPurchaseDate < date
    ? item.lastPurchaseDate
    : new Date(date.getTime() - 1);
  await tx.purchase.create({
    data: {
      itemId: item.id,
      date: previousDate,
      quantity: 0,
      price: previousPrice,
      total: 0,
      stockAdded: false,
      priceOnly: true,
      comment: "Цена из карточки до обновления",
    },
  });
}
