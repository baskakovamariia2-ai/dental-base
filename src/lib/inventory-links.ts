import { prisma } from "./db";
import { aveldentSearch, isAveldent } from "./upd";
import clinicInventory from "@/data/clinic-inventory.json";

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

function supplierSearch(name: string, supplier: string) {
  if (isAveldent(supplier)) return aveldentSearch(name);
  if (/^(озон|ozon)$/i.test(supplier)) return `${shoppingSearches.ozon}${encodeURIComponent(name)}`;
  if (/^(wildberries|вайлдберриз)$/i.test(supplier)) return `${shoppingSearches.wildberries}${encodeURIComponent(name)}`;
  return null;
}

function purchaseLink(purchase: { comment: string | null; supplier: { name: string } | null }) {
  const comment = purchase.comment ?? "";
  const prefix = purchase.supplier ? `${purchase.supplier.name}: ` : "";
  if (!prefix || !comment.startsWith(prefix)) return null;

  const link = comment.slice(prefix.length).trim();
  if (!/^https?:\/\/\S+$/i.test(link)) return null;
  try {
    const url = new URL(link);
    return url.username || url.password ? null : url.href;
  } catch {
    return null;
  }
}

// Ссылка из описи определяет поставщика. По названию ищем нужную разновидность товара.
const aveldentStockNames = new Set(clinicInventory
  .filter((item) => item.url?.startsWith("https://aveldent.ru/"))
  .map((item) => item.name.toLowerCase()));

export async function fillMissingProductLinks(itemId?: string) {
  const items = await prisma.inventoryItem.findMany({
    where: { id: itemId, archivedAt: null, OR: [{ url: null }, { url: "" }, { url: { startsWith: " " } }] },
    select: {
      id: true,
      name: true,
      url: true,
      supplier: { select: { name: true } },
      purchases: {
        where: { quantity: { gt: 0 }, supplierId: { not: null } },
        orderBy: [{ date: "desc" }, { createdAt: "desc" }],
        select: { comment: true, supplier: { select: { name: true } } },
      },
    },
  });
  for (const item of items) {
    if (item.url?.trim()) continue;
    const directLink = item.purchases.map(purchaseLink).find(Boolean);
    const suppliers = [...item.purchases.map((purchase) => purchase.supplier), item.supplier];
    const searchLink = suppliers.map((supplier) => supplier && supplierSearch(item.name, supplier.name)).find(Boolean);
    const url = directLink ?? searchLink ?? (aveldentStockNames.has(item.name.toLowerCase()) ? aveldentSearch(item.name) : null);
    if (!url) continue;

    await prisma.inventoryItem.updateMany({
      where: { id: item.id, archivedAt: null, url: item.url },
      data: { url },
    });
  }
}
