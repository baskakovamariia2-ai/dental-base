// Распознавание надиктованной зубной формулы.
// Пример: «36 37 кариес пломба, 26 пульпит, 48 удалить, 11 наблюдение».
// Работает и в обратном порядке: «пломба 36 и 37, пульпит 26».

import type { ToothStatus } from "@prisma/client";
import { ALL_TEETH } from "./teeth";

export type DictatedItem = {
  tooth: number | null;
  status: ToothStatus | null;
  diagnosis: string | null;
  treatment: string | null;
  note?: string | null;
};

type Kw = { re: RegExp; treatment?: string | ((m: RegExpExecArray) => string); status?: ToothStatus; noPlan?: boolean; noTooth?: boolean };

const CANAL_WORDS: Record<string, number> = { "1": 1, один: 1, одного: 1, одним: 1, "2": 2, два: 2, две: 2, двух: 2, "3": 3, три: 3, трех: 3, "4": 4, четыре: 4, четырех: 4 };
const CANAL_COUNT = "(1|2|3|4|один|одного|одним|два|две|двух|три|тр[её]х|четыре|четыр[её]х)";
const CANAL_PHRASE = CANAL_COUNT + "\\s*(?:[-–—]?[хx]\\s*)?[-–—]?\\s*канал\\S*";
const CANALS = "(?:(?:\\s*[-–—]\\s*|\\s+)(?:(?:на|в)\\s+)?" + CANAL_PHRASE + ")?";
const ENDO_WITH_TOOTH = new RegExp(
  "(пульпит[а-яё]*|периодонтит[а-яё]*)\\s+(?:зуб\\S*\\s+)?(\\d{2})(?:\\s*-?\\s*(?:го|й))?(?:\\s+зуб[^\\s,;:]*)?[\\s,;:–—-]+(" + CANAL_PHRASE + ")", "gi",
);
const ENDO_WITH_SEPARATOR = new RegExp(
  "(пульпит[а-яё]*|периодонтит[а-яё]*)\\s*[,;:]\\s*(" + CANAL_PHRASE + ")", "gi",
);
const withCanals = (base: string) => (m: RegExpExecArray) => {
  const n = m[1] ? CANAL_WORDS[m[1]] : undefined;
  return n ? `${base} — ${n} ${n === 1 ? "канал" : "канала"}` : base;
};

// Порядок важен: более длинные/конкретные фразы раньше
const KEYWORDS: Kw[] = [
  { re: new RegExp("^пульпит[а-яё]*" + CANALS), treatment: withCanals("Пульпит"), status: "PLANNED" },
  { re: new RegExp("^периодонтит[а-яё]*" + CANALS), treatment: withCanals("Периодонтит"), status: "PLANNED" },
  { re: new RegExp("^(?:лечени\\S*\\s+)?(?:канал\\S*|эндо\\S*)" + CANALS), treatment: withCanals("Пульпит"), status: "PLANNED" },
  { re: /^(стар\S*\s+пломб\S*|запломбирован\S*|стоит\s+пломб\S*|лечен\S*|вылечен\S*)/, status: "FILLING", noPlan: true },
  { re: /^((глубок|средн|начальн|вторичн)\S*\s+)?(кари\S*|реставрац\S*|пломб\S*)/, treatment: "Реставрация (кариес)", status: "PLANNED" },
  { re: /^(под\s+удаление|удал\S*|экстракц\S*)/, treatment: "Зуб под удаление", status: "PLANNED" },
  { re: /^(отсутств\S*|нет\s+зуба)/, status: "EXTRACTED", noPlan: true },
  { re: /^(коронк\S*\s+(из\s+)?)?(стекло\s*)?керамик\S*/, treatment: "Коронка стеклокерамика", status: "PLANNED" },
  { re: /^(коронк\S*\s+(из\s+)?)?циркон\S*/, treatment: "Коронка цирконий", status: "PLANNED" },
  { re: /^коронк\S*/, treatment: "Коронка", status: "PLANNED" },
  { re: /^имплант\S*/, treatment: "Имплант", status: "PLANNED" },
  { re: /^(здоров\S*|интакт\S*)/, status: "HEALTHY", noPlan: true },
  { re: /^(чистк\S*|гигиен\S*)/, treatment: "Профессиональная чистка", noTooth: true },
  { re: /^отбел\S*/, treatment: "Отбеливание", noTooth: true },
];

const UNITS: Record<string, number> = {
  один: 1, одна: 1, первый: 1, два: 2, две: 2, второй: 2, три: 3, третий: 3, четыре: 4, четвертый: 4, четвёртый: 4,
  пять: 5, пятый: 5, шесть: 6, шестой: 6, семь: 7, седьмой: 7, восемь: 8, восьмой: 8,
};
const TEENS: Record<string, number> = {
  одиннадцать: 11, двенадцать: 12, тринадцать: 13, четырнадцать: 14, пятнадцать: 15, шестнадцать: 16, семнадцать: 17, восемнадцать: 18,
};
const TENS: Record<string, number> = { двадцать: 20, тридцать: 30, сорок: 40 };

function normalize(text: string) {
  return text
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/(\d+)\s*-?\s*(?:го|ого|ый|ой|й|м|ом|х)(?=\s|$)/g, "$1") // «15-го», «3-х» → «15», «3»
    .replace(/(\d)\s*[-–—.]\s*(\d)/g, "$1 $2") // «3-6» → «3 6»
    .replace(/[,;:!?()«»"]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

type Tok = { kind: "tooth"; n: number } | { kind: "kw"; kw: Kw; treatment: string | null; note: string[] };

function tokenize(text: string): Tok[] {
  const toks: Tok[] = [];
  const pendingNote: string[] = [];
  let s = normalize(text);
  while (s.length) {
    // ключевая фраза
    const kw = KEYWORDS.find((k) => k.re.test(s));
    if (kw) {
      const m = kw.re.exec(s)!;
      const treatment = typeof kw.treatment === "function" ? kw.treatment(m) : kw.treatment ?? null;
      toks.push({ kind: "kw", kw, treatment, note: pendingNote.splice(0) });
      s = s.slice(m[0].length).trim();
      continue;
    }
    const word = s.split(" ")[0];
    let rest = s.slice(word.length).trim();
    // числа цифрами: «36», а также «3 6»
    if (/^\d+$/.test(word)) {
      let n = Number(word);
      if (word.length === 1) {
        const next = rest.split(" ")[0];
        if (/^\d$/.test(next)) {
          n = Number(word + next);
          rest = rest.slice(next.length).trim();
        }
      }
      if (ALL_TEETH.includes(n)) toks.push({ kind: "tooth", n });
      s = rest;
      continue;
    }
    // числа словами: «тридцать шесть», «шестнадцать»
    if (TEENS[word]) {
      toks.push({ kind: "tooth", n: TEENS[word] });
      s = rest;
      continue;
    }
    if (TENS[word]) {
      const next = rest.split(" ")[0];
      if (UNITS[next]) {
        const n = TENS[word] + UNITS[next];
        if (ALL_TEETH.includes(n)) toks.push({ kind: "tooth", n });
        s = rest.slice(next.length).trim();
        continue;
      }
    }
    // прочие слова: служебные пропускаем, а уточнения после диагноза («дистально», «контакт»,
    // «на жевательной поверхности») запоминаем как заметку к этому диагнозу
    const lastTok = [...toks].reverse().find((t) => t.kind === "kw");
    // «контактный кариес»: уточнение перед диагнозом
    if (/^(контакт|дистал|медиал|жеватель|пришеечн|вестибуляр|оральн|н[её]бн|язычн|апроксимал|окклюз|глубок|средн|поверхностн)/.test(word) && !lastTok) {
      pendingNote.push(word);
      s = rest;
      continue;
    }
    if (lastTok?.kind === "kw" && !/^([-–—]+|зуб\S*|и|у|в|нужн\S*|надо|есть|потом|затем|также|еще|ещё|номер)$/.test(word)) lastTok.note.push(word);
    s = rest;
  }
  return toks;
}

type KwTok = { kw: Kw; treatment: string | null; note: string[] };
type Run = { kind: "teeth"; teeth: number[] } | { kind: "kws"; kws: KwTok[] };

function pairTokens(toks: Tok[]): DictatedItem[] {
  const runs: Run[] = [];
  for (const t of toks) {
    const last = runs[runs.length - 1];
    if (t.kind === "tooth") {
      if (last?.kind === "teeth") last.teeth.push(t.n);
      else runs.push({ kind: "teeth", teeth: [t.n] });
    } else {
      const k = { kw: t.kw, treatment: t.treatment, note: t.note };
      if (last?.kind === "kws") last.kws.push(k);
      else runs.push({ kind: "kws", kws: [k] });
    }
  }
  const keywordFirst = runs[0]?.kind === "kws";
  const out: DictatedItem[] = [];

  const emit = (teeth: number[], kws: KwTok[]) => {
    // «пульпит» и «реставрация» вместе — оставляем более серьёзное лечение
    let treatments = [...new Set(kws.filter((k) => k.treatment && !k.kw.noTooth).map((k) => k.treatment!))];
    if (treatments.some((t) => /пульпит|периодонт/i.test(t))) treatments = treatments.filter((t) => !/реставрац/i.test(t));
    const statusKw = kws.find((k) => k.kw.noPlan && k.kw.status) ?? kws.find((k) => k.kw.status);
    const status = statusKw?.kw.status ?? null;
    const note = kws.flatMap((k) => k.note).join(" ").trim() || null;
    for (const tooth of teeth) {
      if (treatments.length) for (const tr of treatments) out.push({ tooth, status, diagnosis: null, treatment: tr, note });
      else out.push({ tooth, status, diagnosis: null, treatment: null, note });
    }
  };

  runs.forEach((r, i) => {
    if (r.kind === "kws") {
      for (const k of r.kws.filter((k) => k.kw.noTooth)) out.push({ tooth: null, status: null, diagnosis: null, treatment: k.treatment });
      return;
    }
    const partner = keywordFirst ? runs[i - 1] : runs[i + 1];
    const fallback = keywordFirst ? runs[i + 1] : runs[i - 1];
    const kwRun = partner?.kind === "kws" ? partner : fallback?.kind === "kws" ? fallback : null;
    if (!kwRun) return;
    emit(r.teeth, kwRun.kws.filter((k) => !k.kw.noTooth));
  });
  return out;
}

/**
 * Понимает разный порядок слов:
 * «15 кариес», «кариес 15 зуба», «36 и 37 контактный кариес», «пульпит 26 зуба 3 канала»,
 * несколько фраз через запятую/точку или «потом», «а также».
 */
export function parseDictation(text: string): DictatedItem[] {
  // «пульпит 26 зуба 3 канала» → «26 пульпит 3 канала»
  const prepared = text
    .replace(/(^|[^\d])(\d)\s*[.,]\s*(\d)(?!\d)/g, "$1$2$3")
    .replace(ENDO_WITH_TOOTH, "$2 $1 $3")
    .replace(ENDO_WITH_SEPARATOR, "$1 $2");
  const segments = prepared
    .split(/[.;,!?\n]+|\s(?:а\s+также|также|далее|потом|затем|ещ[её])\s/i)
    .map((seg) => tokenize(seg))
    .filter((t) => t.length);

  const out: DictatedItem[] = [];
  let pendingTeeth: Tok[] = [];
  for (const toks of segments) {
    const hasTeeth = toks.some((t) => t.kind === "tooth");
    const hasToothKw = toks.some((t) => t.kind === "kw" && !t.kw.noTooth);
    if (hasTeeth && !hasToothKw) {
      // «36, 37, контактный кариес» — номера отдельно от диагноза
      pendingTeeth = [...pendingTeeth, ...toks];
      continue;
    }
    if (!hasTeeth && hasToothKw && pendingTeeth.length) {
      out.push(...pairTokens([...pendingTeeth, ...toks]));
      pendingTeeth = [];
      continue;
    }
    if (pendingTeeth.length && hasTeeth) {
      out.push(...pairTokens([...pendingTeeth, ...toks]));
      pendingTeeth = [];
      continue;
    }
    out.push(...pairTokens(toks));
  }
  // одни номера в конце без диагноза — пропускаем
  // убираем точные дубли
  const seen = new Set<string>();
  return out.filter((i) => {
    const k = `${i.tooth}|${i.treatment}|${i.status}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

export { findPrice } from "./treatments";
