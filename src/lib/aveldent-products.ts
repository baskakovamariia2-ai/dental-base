import products from "@/data/aveldent-products.json";

export function purchaseNameKey(name: string) {
  return name.normalize("NFKC").toLowerCase().replace(/ё/g, "е").replace(/[^а-яa-z0-9]/g, "");
}

const productsByName = new Map(products.flatMap((product) => [
  [purchaseNameKey(product.name), product] as const,
  [purchaseNameKey(product.name.replace(/\(OptraGate 2\)$/, "(OptraGate)")), product] as const,
]));
const productsByPath = new Map(products.map((product) => [product.path, product.id]));

export function aveldentProductLink(name: string) {
  const product = productsByName.get(purchaseNameKey(name));
  return product ? `https://aveldent.ru${product.path}` : null;
}

export function exactProductUrl(input: string | null | undefined) {
  try {
    const url = new URL(input?.trim() ?? "");
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
    if (url.pathname === "/" || url.pathname.includes("/search") || url.searchParams.get("route") === "product/search") return null;
    return url;
  } catch {
    return null;
  }
}

export function sameAveldentProduct(left: URL, right: URL) {
  const id = (url: URL) => {
    if (url.hostname !== "aveldent.ru") return null;
    return productsByPath.get(url.pathname) ?? url.searchParams.get("product_id");
  };
  return left.href === right.href || (id(left) !== null && id(left) === id(right));
}
