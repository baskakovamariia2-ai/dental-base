import { prisma } from "./db";
import { aveldentSearch } from "./upd";
import { aveldentProductLink, exactProductUrl } from "./aveldent-products";

const shoppingSearches = {
  ozon: "https://www.ozon.ru/search/?text=",
  wildberries: "https://www.wildberries.ru/catalog/0/search.aspx?search=",
  web: "https://yandex.ru/search/?text=",
};

export function productSearch(name: string) {
  return `${shoppingSearches.web}${encodeURIComponent(`${name} купить`)}`;
}

export function isProductSearch(url: string) {
  return url.startsWith(aveldentSearch("")) || Object.values(shoppingSearches).some((prefix) => url.startsWith(prefix));
}

function purchaseLink(purchase: { comment: string | null; supplier: { name: string } | null }) {
  const comment = purchase.comment ?? "";
  const prefix = purchase.supplier ? `${purchase.supplier.name}: ` : "";
  if (!prefix || !comment.startsWith(prefix)) return null;

  return exactProductUrl(comment.slice(prefix.length))?.href ?? null;
}

export async function fillMissingProductLinks(itemId?: string) {
  const items = await prisma.inventoryItem.findMany({
    where: { id: itemId, archivedAt: null, OR: [
      { url: null }, { url: "" }, { url: { startsWith: " " } }, { url: { contains: "route=product/search" } },
    ] },
    select: {
      id: true,
      name: true,
      url: true,
      purchases: {
        where: { quantity: { gt: 0 }, supplierId: { not: null }, comment: { contains: "://" } },
        orderBy: [{ date: "desc" }, { createdAt: "desc" }],
        select: { comment: true, supplier: { select: { name: true } } },
      },
    },
  });
  for (const item of items) {
    if (exactProductUrl(item.url)) continue;
    const directLink = item.purchases.map(purchaseLink).find(Boolean);
    const url = directLink ?? aveldentProductLink(item.name);
    if (!url) continue;

    await prisma.inventoryItem.updateMany({
      where: { id: item.id, archivedAt: null, url: item.url },
      data: { url },
    });
  }
}
