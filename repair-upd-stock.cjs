const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

const normalize = (name) => name.toLowerCase().replace(/ё/g, 'е');
const page = (productId) => `https://aveldent.ru/index.php?route=product/product&product_id=${productId}`;
const orderBy = [{date:'desc'}, {createdAt:'desc'}, {id:'desc'}];

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function repair(tx, [number, orderNumber, day, total, rules]) {
  const comment = `УПД № ${number}`;
  assert(Array.isArray(rules) && rules.length > 0 && rules.reduce((sum, rule) => sum + rule[4], 0) === total,
    'Запланированные суммы не сходятся с документом.');
  const document = await tx.updImport.findMany({where:{number,OR:[{orderNumber},{orderNumber:null}]}});
  assert(document.length === 1 && document[0].rows === rules.length && document[0].total === total &&
    document[0].date.toISOString().slice(0,10) === day && /авельдент|робус/i.test(document[0].seller),
    'Запись УПД не совпала. Изменения отменены.');
  const purchases = (await tx.purchase.findMany({where:{comment,priceOnly:false},include:{item:true}}))
    .filter((purchase) => purchase.date.toISOString().slice(0,10) === day);
  assert(purchases.length === rules.length, 'Количество закупок по УПД изменилось. Изменения отменены.');
  const activeItems = await tx.inventoryItem.findMany({where:{archivedAt:null}});
  const visited = new Set();
  const report = [];
  for (const [source, target, quantity, oldTotal, amount, productId, newName, newUnit] of rules) {
    assert(Number.isInteger(productId) && productId > 0 && quantity > 0 && amount > 0, 'Недопустимые параметры позиции.');
    const sourcePattern = new RegExp(source, 'iu');
    const targetPattern = target && new RegExp(target, 'iu');
    const match = (pattern, name) => pattern && pattern.test(normalize(name));
    const selected = purchases.filter((purchase) => purchase.quantity === quantity &&
      [oldTotal,amount].includes(purchase.total) &&
      (match(sourcePattern,purchase.item.name) || match(targetPattern,purchase.item.name) || purchase.item.name === newName));
    assert(selected.length === 1 && !visited.has(selected[0].id), `Строка не найдена однозначно: ${source}`);
    const purchase=selected[0];
    const original=purchase.item;
    visited.add(purchase.id);
    assert(purchase.stockAdded && !original.archivedAt && original.countable &&
      [Math.round(oldTotal/quantity),Math.round(amount/quantity)].includes(purchase.price),
      `Закупка изменилась: ${original.name}`);
    let destination=original;
    if (targetPattern) {
      const candidates=activeItems.filter((item) => match(targetPattern,item.name) || item.name === newName);
      assert(candidates.length <= 1, `Нашлось несколько подходящих карточек: ${target}`);
      if (candidates.length) destination=candidates[0];
      else {
        assert(newName && newUnit, `Нет карточки для переноса: ${target}`);
        destination=await tx.inventoryItem.create({data:{
          name:newName,unit:newUnit,category:original.category,trackPerVisit:original.trackPerVisit,
          supplierId:purchase.supplierId,url:page(productId),
        }});
        activeItems.push(destination);
      }
    }
    const moved=destination.id !== original.id;
    const price=Math.round(amount/quantity);
    if (moved) {
      assert(destination.countable && original.quantity >= quantity, `Недостаточный остаток или другой режим учёта: ${original.name}`);
      assert(/^шт\.?$|^упак\.?$|^шприц$|^пач\.?$/i.test(destination.unit),
        `Единицы новой карточки требуют сверки: ${destination.name} (${destination.unit})`);
      if ((!destination.lastPurchaseDate || destination.lastPurchaseDate <= purchase.date) &&
          destination.currentPrice !== null && destination.currentPrice !== price) {
        const previous=await tx.purchase.findFirst({where:{itemId:destination.id},orderBy});
        if (previous?.price !== destination.currentPrice) {
          const previousDate=new Date(Math.min(destination.lastPurchaseDate?.getTime() ?? Infinity,purchase.date.getTime()-1));
          await tx.purchase.create({data:{
            itemId:destination.id,date:previousDate,quantity:0,price:destination.currentPrice,total:0,
            priceOnly:true,stockAdded:false,comment:'Цена из карточки до обновления',
          }});
        }
      }
    }
    await tx.purchase.update({where:{id:purchase.id},data:{itemId:destination.id,price,total:amount}});
    if (moved) {
      const last=await tx.purchase.findFirst({where:{itemId:original.id},orderBy});
      const wrongLatest=original.lastPurchaseDate?.getTime()===purchase.date.getTime();
      await tx.inventoryItem.update({where:{id:original.id},data:{
        quantity:{decrement:quantity},
        ...(wrongLatest && original.lastPurchasePrice===purchase.price ? {lastPurchasePrice:last?.price ?? null,lastPurchaseDate:last?.date ?? null} : {}),
        ...(wrongLatest && original.currentPrice===purchase.price ? {currentPrice:last?.price ?? null} : {}),
      }});
    }
    const latest=await tx.purchase.findFirst({where:{itemId:destination.id},orderBy});
    const canSetCurrent=!destination.lastPurchaseDate || destination.lastPurchaseDate <= purchase.date;
    const corrected=await tx.inventoryItem.update({where:{id:destination.id},data:{
      ...(moved ? {quantity:{increment:quantity}} : {}),
      ...(latest?.id===purchase.id && canSetCurrent ? {lastPurchasePrice:price,lastPurchaseDate:purchase.date,
        ...(moved || destination.currentPrice===purchase.price || destination.currentPrice===null ? {currentPrice:price} : {})} : {}),
      ...(canSetCurrent || !destination.url || /[?&]route=product\/search/.test(destination.url) ? {url:page(productId)} : {}),
      supplierId:destination.supplierId ?? purchase.supplierId,
    }});
    report.push(`${corrected.name} · ${quantity} · ${amount} ₽ · остаток ${corrected.quantity}${moved ? ' · перенесено' : ''}`);
  }
  const corrected=await tx.purchase.findMany({where:{id:{in:[...visited]}},select:{total:true}});
  assert(corrected.length===rules.length && corrected.reduce((sum,purchase)=>sum+purchase.total,0)===total,
    'Итог закупок не совпал с УПД. Изменения отменены.');
  return report;
}

(async () => {
  const plan=JSON.parse(process.argv[2]);
  const result=await prisma.$transaction((tx)=>repair(tx,plan),{isolationLevel:'Serializable',timeout:30000});
  for (const line of result) console.log(line);
  console.log(`Готово: УПД № ${plan[0]}, ${result.length} позиций, ${plan[3]} ₽.`);
})().catch((error)=>{
  console.error(`Коррекция не записана: ${error.message}`);
  process.exitCode=1;
}).finally(()=>prisma.$disconnect());
