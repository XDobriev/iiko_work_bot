import { InvoiceData, InvoiceItem, WarehouseType } from '../types/index.js';
import { classifyItemWarehouse, isHouseholdItemName, normalizeClassifierText } from './warehouse-classifier.js';
import { completeInvoiceDate, normalizeInvoiceDate } from './invoice-date.js';
import { roundMoney } from './invoice-rules.js';

export interface ParseEditResult {
  success: boolean;
  data?: InvoiceData;
  message: string;
  isDeterministicError?: boolean;
}

const dateCommand = /^дата\s*[:\-–]\s*(\d{4}-\d{2}-\d{2}|\d{1,2}\.\d{1,2}(?:\.(?:\d{4}|\d{2}))?)$/i;
/** «2 кг по 300 руб/кг» is how people say «2 кг * 300»; the card itself writes «2 кг × 300 ₽». */
const spokenAmounts = (text: string) => text
  .replace(/(\d)\s*(?:руб[а-я]*\.?|р\.?|₽)(?:\s*(?:\/|за)\s*[а-я]+\.?)?(?=\s|$|=)/gi, '$1')
  .replace(/\s+по\s+(?=\d)|\s+×\s+(?=\d)/gi, ' * ')
  .trim();
const addCommand = /^(?:\+|добав(?:ить|ь)(?=\s|$))\s*(.*)$/i;
/** «1: …», «1. …», «1 …» and «1 - …», but not the formula «1-2». */
const lineNumber = /^(\d+)(?:\s+[-–—]\s+|[\s.:)]+)(.*)$/;
/** «#2: …», «№2: …» and «строка 2: …» mean line 2. */
const linePrefix = /^(?:[#№]\s*|строк[аеу]\s+|позици[яию]\s+)(?=\d)/i;
/** A sentence, not a line of the invoice: the model reads it. */
const spokenVerb = /^(?:добав|измен|исправ|поменя|замен|удал|убер|убра|сдела|постав|перенес|пусть|нужно|надо|вместо)/i;
const numberCommand = /^номер(?: накладной| поставщика)?\s*:\s*№?\s*(.*)$/i;

/**
 * Safely evaluates math expressions like "4*6.5", "1250/5", "10+2.5", "3*0.38"
 * using a deterministic recursive-descent parser (zero eval / new Function).
 */
export function evaluateMath(raw: string): number | null {
  const cleaned = raw.trim().replace(/\s+/g, '').replace(/,/g, '.');
  if (!cleaned || !/^[\d.+\-*/()]+$/.test(cleaned)) {
    return null;
  }

  // Tokenize
  const tokens: string[] = [];
  let i = 0;
  while (i < cleaned.length) {
    const ch = cleaned[i];
    if (ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '(' || ch === ')') {
      tokens.push(ch);
      i++;
    } else if ((ch >= '0' && ch <= '9') || ch === '.') {
      let numStr = '';
      let hasDot = false;
      while (i < cleaned.length && ((cleaned[i] >= '0' && cleaned[i] <= '9') || cleaned[i] === '.')) {
        if (cleaned[i] === '.') {
          if (hasDot) return null; // e.g. 1.2.3
          hasDot = true;
        }
        numStr += cleaned[i];
        i++;
      }
      tokens.push(numStr);
    } else {
      return null;
    }
  }

  let pos = 0;

  function peek(): string | undefined {
    return tokens[pos];
  }

  function consume(): string {
    return tokens[pos++];
  }

  function parseExpression(): number {
    let left = parseTerm();
    while (pos < tokens.length && (peek() === '+' || peek() === '-')) {
      const op = consume();
      const right = parseTerm();
      if (op === '+') {
        left += right;
      } else {
        left -= right;
      }
    }
    return left;
  }

  function parseTerm(): number {
    let left = parseFactor();
    while (pos < tokens.length && (peek() === '*' || peek() === '/')) {
      const op = consume();
      const right = parseFactor();
      if (op === '*') {
        left *= right;
      } else {
        if (right === 0) throw new Error('Division by zero');
        left /= right;
      }
    }
    return left;
  }

  function parseFactor(): number {
    if (pos >= tokens.length) throw new Error('Unexpected end');
    if (peek() === '+') {
      consume();
      return parseFactor();
    }
    if (peek() === '-') {
      consume();
      return -parseFactor();
    }
    return parsePrimary();
  }

  function parsePrimary(): number {
    const t = peek();
    if (!t) throw new Error('Unexpected end of expression');
    if (t === '(') {
      consume(); // '('
      const val = parseExpression();
      if (consume() !== ')') throw new Error('Expected )');
      return val;
    }
    const num = Number(consume());
    if (isNaN(num)) throw new Error('Invalid number');
    return num;
  }

  try {
    const val = parseExpression();
    if (pos !== tokens.length) return null;
    return Number.isFinite(val) ? Number(val.toPrecision(15)) : null;
  } catch {
    return null;
  }
}

/**
 * Parses quantity and extracts unit/grams.
 * Examples:
 *   "380г" -> { qty: 0.38, unit: "кг" }
 *   "15кг" -> { qty: 15, unit: "кг" }
 *   "4*6.5кг" -> { qty: 26, unit: "кг" }
 *   "1бан" -> { qty: 1, unit: "бан" }
 *   "5уп" -> { qty: 5, unit: "уп" }
 *   "20л" -> { qty: 20, unit: "л" }
 *   "10" -> { qty: 10, unit: undefined }
 */
export function parseQuantityAndUnit(raw: string): { qty: number; unit?: string } | null {
  const trimmed = raw.trim().replace(/,/g, '.').replace(/(\p{L})\.$/u, '$1');

  // Check for grams: e.g. "380г", "380гр", "380g", "4*380г"
  const gramMatch = trimmed.match(/^([\d.+\-*/()]+)\s*(?:г|гр|g)$/i);
  if (gramMatch) {
    const mathVal = evaluateMath(gramMatch[1]);
    if (mathVal !== null && mathVal > 0) {
      // Auto-convert grams to kg
      return { qty: mathVal / 1000, unit: 'кг' };
    }
  }

  // Check for other units attached: "15кг", "1бан", "5уп", "20л", "10шт", "3бут", "4ящ"
  const unitMatch = trimmed.match(/^([\d.+\-*/()]+)\s*([a-zа-яё]+)?$/i);
  if (unitMatch) {
    const mathVal = evaluateMath(unitMatch[1]);
    if (mathVal !== null && mathVal > 0) {
      let unit = unitMatch[2]?.toLowerCase();
      if (unit) {
        if (unit.startsWith('кг') || unit === 'kg') unit = 'кг';
        else if (unit.startsWith('шт') || unit === 'pcs') unit = 'шт';
        else if (unit.startsWith('бан')) unit = 'бан';
        else if (unit.startsWith('бут')) unit = 'бут';
        else if (unit.startsWith('уп') || unit.startsWith('пач')) unit = 'уп';
        else if (unit.startsWith('л') || unit === 'l') unit = 'л';
        else if (unit.startsWith('ящ')) unit = 'ящ';
        else if (unit.startsWith('г') || unit === 'g') {
          return { qty: mathVal / 1000, unit: 'кг' };
        }
      }
      return { qty: mathVal, unit };
    }
  }

  return null;
}

/**
 * Extracts and removes warehouse tags ([хоз], [кухня]) from raw item name,
 * returning clean name and detected/fallback warehouse.
 */
export function extractNameAndWarehouse(
  rawName: string,
  fallbackWarehouse?: WarehouseType
): { name: string; warehouse?: WarehouseType } {
  let cleanName = rawName.trim();
  let itemWh: WarehouseType | undefined;

  if (/\[\s*(хоз\S*|house\S*)\s*\]/i.test(cleanName)) {
    itemWh = 'household';
    cleanName = cleanName.replace(/\[\s*(хоз\S*|house\S*)\s*\]/i, '').trim();
  } else if (/\[\s*(кухн\S*|kitchen\S*)\s*\]/i.test(cleanName)) {
    itemWh = 'kitchen';
    cleanName = cleanName.replace(/\[\s*(кухн\S*|kitchen\S*)\s*\]/i, '').trim();
  } else if (isHouseholdItemName(cleanName)) {
    itemWh = 'household';
  } else if (fallbackWarehouse) {
    itemWh = fallbackWarehouse;
  }

  return { name: cleanName, warehouse: itemWh };
}

/**
 * Formats invoice into a compact, easily readable and editable text block.
 * When rendered in <code> in Telegram, a single click/tap copies it to clipboard.
 */
export function formatEditableInvoice(data: InvoiceData): string {
  const lines: string[] = [];
  lines.push(`Поставщик: ${data.supplier || 'Не указан'}`);
  if (data.supplier_invoice_number) lines.push(`Номер накладной: ${data.supplier_invoice_number}`);
  lines.push(`Дата: ${data.date || 'ДД.ММ.ГГГГ'}`);
  lines.push(`Склад: ${data.warehouse === 'household' ? 'Хоз' : 'Кухня'}`);

  data.items.forEach((item, index) => {
    const unitStr = item.unit ? ` ${item.unit}` : '';
    const automaticWarehouse = classifyItemWarehouse(item.name, undefined, data.warehouse);
    const whTag = (item.warehouse && item.warehouse !== automaticWarehouse)
      ? ` [${item.warehouse === 'household' ? 'хоз' : 'кухня'}]`
      : '';
    lines.push(`${index + 1}. ${item.name}${whTag}: ${item.qty}${unitStr} * ${item.price}`);
  });

  return lines.join('\n');
}

const normalizedName = (name: string) => normalizeClassifierText(name);

function updateItemName(item: InvoiceItem, rawName: string): void {
  const { name, warehouse } = extractNameAndWarehouse(rawName);
  if (normalizedName(name) !== normalizedName(item.name)) {
    item.name = name;
    delete item.iiko_product_name;
    delete item.iiko_product_id;
    delete item.iikoMapping;
    if (warehouse) item.warehouse = warehouse;
  } else if (warehouse && name !== rawName.trim()) {
    item.warehouse = warehouse;
  }
}

function parseTemplateQuantity(raw: string, previousUnit?: string): ReturnType<typeof parseQuantityAndUnit> {
  if (previousUnit && raw.endsWith(` ${previousUnit}`)) {
    const quantity = raw.slice(0, -previousUnit.length - 1).trim();
    if (/^(?:\d+[.,]?\d*|[.,]\d+)(?:e[+-]?\d+)?$/i.test(quantity)) {
      const qty = Number(quantity.replace(',', '.'));
      if (Number.isFinite(qty)) return { qty, unit: previousUnit };
    }
  }
  return parseQuantityAndUnit(raw);
}

/**
 * Splits an expression containing quantity (and optional name) into name and quantity string.
 * Examples:
 *   "Оливки 1 бан" -> { name: "Оливки", qtyStr: "1 бан" }
 *   "Оливки: 1 бан" -> { name: "Оливки", qtyStr: "1 бан" }
 *   "4*6.5кг" -> { qtyStr: "4*6.5кг" }
 *   "1 бан" -> { qtyStr: "1 бан" }
 *   "15" -> { qtyStr: "15" }
 */
export function splitNameAndQuantity(str: string): { name?: string; qtyStr: string } {
  const trimmed = str.trim();

  // The template uses a colon after the entire name. A dash in a bare formula is subtraction.
  const separated = trimmed.match(/^(.+):\s*([\d(].*)$/)
    || trimmed.match(/^(.*?\p{L}.*?)\s*[-–—]\s*([\d(].*)$/u);
  if (separated) {
    return { name: separated[1].trim(), qtyStr: separated[2].trim() };
  }

  // If there are words before digits (e.g. "Оливки 1 бан" or "Томаты черри 4*6.5кг" or "Расходники [хоз] 1")
  const wordPrefixMatch = trimmed.match(/^([a-zа-яё\s"«»№\[\]]+?)\s+([\d(].*)$/i);
  if (wordPrefixMatch) {
    return { name: wordPrefixMatch[1].trim(), qtyStr: wordPrefixMatch[2].trim() };
  }

  return { qtyStr: trimmed };
}

interface LineAmounts { name?: string; qty: number; unit?: string; price: number; sum: number }

function readLeftSide(left: string, previousUnit: string | undefined, unitRequired: boolean): { name?: string; qty: number; unit?: string } | null {
  const { name, qtyStr } = splitNameAndQuantity(left);
  const quantity = parseTemplateQuantity(qtyStr, previousUnit);
  if (quantity) return { name, ...quantity };

  // The name has digits or signs of its own («Молоко 3.2% 10 л»): the quantity is what stands last.
  const last = left.trim().match(/^(.+)\s+([\d(][\d.,+\-*/()]*\s*(\p{L}*)\.?)$/u);
  if (!last || (unitRequired && !last[3])) return null;
  const longName = last[1].replace(/\s*[:–—-]$/, '').trim();
  // «12 кг * 600» is a formula, not a name.
  if (!/\p{L}/u.test(longName) || /[*=]|\s[xх×]$/i.test(longName)) return null;
  const amount = parseTemplateQuantity(last[2], previousUnit);
  return amount && { name: longName, ...amount };
}

/** Reads «[name] quantity * price», «[name] quantity = sum» and, with `spaced`, «[name] quantity price». */
function readAmounts(text: string, previousUnit: string | undefined, spaced: boolean): LineAmounts | null {
  const equalIdx = text.lastIndexOf('=');
  if (equalIdx > 0) {
    const total = evaluateMath(text.slice(equalIdx + 1));
    const left = readLeftSide(text.slice(0, equalIdx), previousUnit, true);
    if (left && total !== null && left.qty > 0) return { ...left, price: total / left.qty, sum: total };
  }

  const product = equalIdx > 0 ? text.slice(0, equalIdx) : text;
  const multIdx = Math.max(product.lastIndexOf('*'), product.lastIndexOf('x'), product.lastIndexOf('х'));
  if (multIdx > 0) {
    const price = evaluateMath(product.slice(multIdx + 1));
    const left = price === null ? null : readLeftSide(product.slice(0, multIdx), previousUnit, false);
    if (left) return { ...left, price: price!, sum: roundMoney(left.qty * price!) };
  }

  const spaceIdx = text.lastIndexOf(' ');
  if (spaced && spaceIdx > 0) {
    const price = evaluateMath(text.slice(spaceIdx + 1));
    const left = price === null ? null : readLeftSide(text.slice(0, spaceIdx), previousUnit, true);
    if (left) return { ...left, price: price!, sum: roundMoney(left.qty * price!) };
  }
  return null;
}

/** The text as it is first: a name may contain «по 1» or a sign that only looks like a formula. */
function parseAmounts(text: string, previousUnit?: string, spaced = true): LineAmounts | null {
  return readAmounts(text.trim(), previousUnit, spaced) ?? readAmounts(spokenAmounts(text.trim()), previousUnit, spaced);
}

const warehouseName = (warehouse?: WarehouseType) => warehouse === 'household' ? 'Хоз' : 'Кухня';
const refuse = (message: string): ParseEditResult => ({ success: false, isDeterministicError: true, message });

/** Adds «Чеснок 2 кг * 300» to `data`. */
function addLine(data: InvoiceData, text: string): ParseEditResult {
  const amounts = parseAmounts(text);
  if (!amounts?.name || amounts.qty <= 0) {
    return refuse((text ? `Чтобы добавить «${text}», укажите количество и цену.` : 'Для добавления позиции укажите название, количество и цену.')
      + ' Например: «+ Томаты 5 кг * 180» или «+ Томаты 5 180».');
  }
  const { name, warehouse } = extractNameAndWarehouse(amounts.name, data.warehouse || 'kitchen');
  const { qty, price, sum, unit = 'шт' } = amounts;
  data.items.push({ name, qty, price, sum, unit, warehouse });
  return {
    success: true, data,
    message: `➕ Добавлена строка #${data.items.length}: «${name}» (${warehouseName(warehouse)}) — ${qty} ${unit} по ${price} ₽ = ${sum} ₽.`
  };
}

/** Changes line `index` of `data`: the whole line, only its quantity, price or sum. */
function editLine(data: InvoiceData, index: number, text: string): ParseEditResult {
  const item = data.items[index];
  if (!item) return refuse(`Строка #${index + 1} не найдена. Всего в накладной строк: ${data.items.length}.`);
  const row = index + 1;
  const apply = (qty: number, price: number, sum: number, unit = item.unit): ParseEditResult => {
    Object.assign(item, { qty, price, sum }, unit ? { unit } : {});
    return {
      success: true, data,
      message: `✏️ Строка #${row} обновлена: «${item.name}» — ${qty}${unit ? ` ${unit}` : ''} по ${price} ₽ = ${sum} ₽.`
    };
  };
  const unclear = () => refuse(
    `Для изменения строки #${row} («${item.name}») укажите количество и цену или одно значение. `
    + `Например: «${row}: 15 * 600», «${row}: 12 кг» или «${row}: цена 650».`);

  const field = text.match(/^(цена|количество|кол-во|кол|сумма)(?![а-яё])\s*[:=–—-]?\s*(.*)$/i);
  if (field) {
    const kind = field[1].toLowerCase();
    const value = spokenAmounts(field[2]);
    if (kind.startsWith('кол')) return changeQuantity(value, true);
    const amount = evaluateMath(value);
    if (amount === null || amount < 0) return unclear();
    if (kind === 'цена') return apply(item.qty, amount, roundMoney(item.qty * amount));
    return item.qty > 0 ? apply(item.qty, amount / item.qty, amount) : unclear();
  }

  const amounts = parseAmounts(text, item.unit);
  if (amounts && amounts.qty > 0) {
    if (amounts.name && amounts.name.length > 1) {
      const target = normalizedName(extractNameAndWarehouse(amounts.name).name);
      const other = data.items.findIndex(row => normalizedName(row.name) === target);
      if (other >= 0 && normalizedName(item.name) !== target) {
        return refuse(`Строка #${row} — «${item.name}», а «${data.items[other].name}» стоит под номером ${other + 1}. Проверьте номер строки.`);
      }
      updateItemName(item, amounts.name);
    }
    return apply(amounts.qty, amounts.price, amounts.sum, amounts.unit);
  }
  return changeQuantity(spokenAmounts(text), false);

  /** A bare number could be a price, and another unit needs another price: both are asked about. */
  function changeQuantity(value: string, unitOptional: boolean): ParseEditResult {
    const quantity = parseTemplateQuantity(value, item.unit);
    if (!quantity || quantity.qty <= 0 || (!quantity.unit && !unitOptional)
      || (quantity.unit && item.unit && quantity.unit !== item.unit)) return unclear();
    return apply(quantity.qty, item.price, roundMoney(quantity.qty * item.price), quantity.unit);
  }
}

/** Applies a message that names some lines of the invoice; the other lines stay as they are. */
function editNamedLines(data: InvoiceData, lines: string[]): ParseEditResult | null {
  const changed: number[] = [];
  let added = 0;
  let last: ParseEditResult | undefined;
  for (const line of lines) {
    const addition = line.match(addCommand);
    if (addition) {
      last = addLine(data, addition[1]);
      if (!last.success && !line.startsWith('+')) return null;
      added++;
    } else {
      const numbered = line.match(lineNumber);
      const amounts = numbered ? undefined : parseAmounts(line, undefined, false);
      if (!numbered && (!amounts?.name || spokenVerb.test(line))) return null;
      if (numbered) {
        const index = Number(numbered[1]) - 1;
        last = editLine(data, index, numbered[2]);
        changed.push(index + 1);
      } else {
        const name = extractNameAndWarehouse(amounts!.name!).name;
        const wanted = normalizedName(name);
        const rows = data.items.flatMap((item, index) => normalizedName(item.name) === wanted ? [index] : []);
        if (rows.length !== 1) return refuse(unknownLine(data, line, name, rows));
        last = editLine(data, rows[0], line);
        changed.push(rows[0] + 1);
      }
    }
    if (!last.success) return last;
  }
  if (lines.length === 1) return last!;
  const parts = [
    changed.length ? `✏️ Изменены строки: ${changed.join(', ')}.` : '', added ? `➕ Добавлено строк: ${added}.` : ''
  ].filter(Boolean);
  return { success: true, data, message: parts.join(' ') };
}

function unknownLine(data: InvoiceData, line: string, name: string, same: number[]): string {
  if (same.length) {
    return `Позиция «${name}» есть в строках ${same.map(index => index + 1).join(', ')}. Укажите номер, например: «${same[0] + 1}: 15 * 600».`;
  }
  const wanted = normalizedName(name);
  const similar = data.items.flatMap((item, index) => {
    const known = normalizedName(item.name);
    return wanted && known && (known.includes(wanted) || wanted.includes(known)) ? [`${index + 1} — «${item.name}»`] : [];
  }).slice(0, 5);
  return `В накладной нет строки «${name}», поэтому ничего не изменено.`
    + (similar.length ? `\nПохожие строки: ${similar.join(', ')}. Чтобы исправить строку, начните с её номера.` : '\nЧтобы исправить строку, начните с её номера.')
    + `\nЧтобы добавить новую: «+ ${line}».`;
}

/**
 * Parses user edit input: supports formulas ("4*6.5"), "= total" syntax,
 * unit conversions (grams -> kg, cans, packs), deletions, and full text paste.
 */
export function parseInvoiceEditText(rawText: string, current: InvoiceData): ParseEditResult {
  const text = rawText.trim();
  if (!text) {
    return { success: false, message: 'Пустой ввод. Отправьте строку с правкой или обновленный список.' };
  }

  // Clone current data (all fields — notes and model_used must survive a command edit)
  const updated: InvoiceData = {
    ...current,
    items: current.items.map(it => ({ ...it }))
  };

  const lines = text.split(/\r?\n/).map(l => l.trim().replace(linePrefix, '')).filter(Boolean);

  // 1. Single-line command checks
  if (lines.length === 1) {
    const single = lines[0];

    // 1a. Delete command: "удалить 2", "удали 2", "del 2", "- 2", "-2"
    const delMatch = single.match(/^(?:удалить|удали|del|-)\s*(\d+)$/i);
    if (delMatch) {
      const idx = parseInt(delMatch[1], 10) - 1;
      if (idx < 0 || idx >= updated.items.length) {
        return {
          success: false,
          isDeterministicError: true,
          message: `Строка #${idx + 1} не найдена. Всего в накладной строк: ${updated.items.length}. Проверьте номер в карточке выше.`
        };
      }
      const removed = updated.items.splice(idx, 1)[0];
      return {
        success: true,
        data: updated,
        message: `🗑 Удалена позиция #${idx + 1}: «${removed.name}».`
      };
    }

    // 1b. Metadata commands
    const number = single.match(numberCommand);
    if (number) {
      updated.supplier_invoice_number = number[1].trim() || undefined;
      return { success: true, data: updated, message: updated.supplier_invoice_number ? 'Номер накладной поставщика обновлён.' : 'Номер накладной поставщика очищен.' };
    }
    const supMatch = single.match(/^поставщик\s*[:\-–]\s*(.+)$/i);
    if (supMatch) {
      updated.supplier = supMatch[1].trim();
      // Naming the supplier, even the same one, is the user's own confirmation.
      delete updated.supplier_guess;
      return { success: true, data: updated, message: `Поставщик изменен на «${updated.supplier}».` };
    }

    const dateMatch = single.match(dateCommand);
    if (dateMatch) {
      const date = completeInvoiceDate(dateMatch[1]);
      if (!normalizeInvoiceDate(date)) return refuse(`Проверьте дату «${dateMatch[1]}».`);
      updated.date = date;
      return { success: true, data: updated, message: `Дата изменена на «${updated.date}».` };
    }

    const whMatch = single.match(/^склад\s*[:\-–]\s*(.+)$/i);
    if (whMatch) {
      const val = whMatch[1].trim().toLowerCase();
      if (val.includes('хоз') || val.includes('house')) {
        const newWh: WarehouseType = 'household';
        updated.warehouse = newWh;
        for (const it of updated.items) {
          it.warehouse = newWh;
        }
        return { success: true, data: updated, message: `Склад изменен на «Хоз склад».` };
      } else if (val.includes('кухн') || val.includes('kitchen')) {
        const newWh: WarehouseType = 'kitchen';
        updated.warehouse = newWh;
        for (const it of updated.items) {
          it.warehouse = newWh;
        }
        return { success: true, data: updated, message: `Склад изменен на «Склад Кухня».` };
      } else {
        return {
          success: false,
          isDeterministicError: true,
          message: `Неизвестный склад «${whMatch[1].trim()}». Укажите «Склад: Кухня» или «Склад: Хоз».`
        };
      }
    }

    // 1b-2. Item warehouse command: e.g. "1: склад хоз", "1 склад кухня", "1 хоз", "1 кухня", "#1 - хоз", "1 - хоз"
    const whItemMatch = single.match(/^#?(\d+)[\s.:)\-–]+(?:склад\s+)?(кухня|хоз|хозсклад|kitchen|household)$/i);
    if (whItemMatch) {
      const idx = parseInt(whItemMatch[1], 10) - 1;
      if (idx < 0 || idx >= updated.items.length) {
        return {
          success: false,
          isDeterministicError: true,
          message: `Строка #${idx + 1} не найдена. Всего в накладной строк: ${updated.items.length}.`
        };
      }
      const val = whItemMatch[2].toLowerCase();
      const newWh: WarehouseType = (val.includes('хоз') || val.includes('house')) ? 'household' : 'kitchen';
      updated.items[idx].warehouse = newWh;
      return {
        success: true,
        data: updated,
        message: `🏭 Позиция #${idx + 1} «${updated.items[idx].name}» переведена на ${newWh === 'household' ? 'Хоз склад' : 'Склад Кухня'}.`
      };
    }

    // 1c. Add command: "+ Томаты 4*6.5кг * 150" or "+ Оливки 1бан = 180" or "добавить Сыр 1.2кг * 500"
    const addMatch = single.match(addCommand);
    if (addMatch) {
      const result = addLine(updated, addMatch[1]);
      // «добавь пометку, что накладная срочная» is a sentence for the model; «+ Лук» only lacks its price.
      return result.success || single.startsWith('+') ? result : unknownFormat();
    }

    // 1d. Edit single item by index: e.g. "1: 15 * 600", "1: 4*6.5кг * 250", "1: 380г = 180", "1: цена 650"
    const lineIdxMatch = single.match(lineNumber);
    if (lineIdxMatch) return editLine(updated, Number(lineIdxMatch[1]) - 1, lineIdxMatch[2]);
  }

  // 2. A list of lines, with or without the invoice details
  const itemLines: string[] = [];
  const details = new Set<'supplier' | 'date' | 'warehouse'>();
  for (const line of lines) {
    const number = line.match(numberCommand);
    if (number) {
      updated.supplier_invoice_number = number[1].trim() || undefined;
      continue;
    }
    const sMatch = line.match(/^поставщик\s*[:\-–]\s*(.+)$/i);
    if (sMatch) {
      details.add('supplier');
      updated.supplier = sMatch[1].trim();
      continue;
    }
    // An invoice without a date is copied out with a placeholder; left as is, the date stays unset
    if (/^дата\s*[:\-–]\s*(?:дд\.мм\.гггг)?$/i.test(line)) {
      details.add('date');
      continue;
    }
    const dMatch = line.match(dateCommand);
    if (dMatch) {
      const date = completeInvoiceDate(dMatch[1]);
      if (!normalizeInvoiceDate(date)) return refuse(`Проверьте дату «${dMatch[1]}».`);
      details.add('date');
      updated.date = date;
      continue;
    }
    const wMatch = line.match(/^склад\s*[:\-–]\s*(кухня|хоз|хозсклад|kitchen|household)/i);
    if (wMatch) {
      details.add('warehouse');
      const val = wMatch[1].toLowerCase();
      updated.warehouse = (val.includes('хоз') || val.includes('house')) ? 'household' : 'kitchen';
      continue;
    }
    itemLines.push(line);
  }

  // Only the whole template says which lines are gone. Anything shorter changes the lines it names.
  if (details.size < 3 && current.items.length > 0) {
    if (details.has('supplier')) delete updated.supplier_guess;
    if (details.has('warehouse')) for (const item of updated.items) item.warehouse = updated.warehouse;
    if (itemLines.length) return editNamedLines(updated, itemLines) ?? unknownFormat();
    return details.size ? { success: true, data: updated, message: 'Реквизиты накладной обновлены.' } : unknownFormat();
  }

  const newItems: InvoiceItem[] = [];
  const unrecognized: string[] = [];
  for (const line of itemLines) {
    // Strip leading index if present (e.g. "1. " or "1) ")
    const numbered = line.match(/^(\d+)[\s.:)]+\s*(.+)$/);
    const original = numbered ? current.items[Number(numbered[1]) - 1] : undefined;
    const amounts = parseAmounts(numbered?.[2] || line, original?.unit, false);
    if (!amounts?.name) {
      unrecognized.push(line);
      continue;
    }
    const { name, warehouse } = extractNameAndWarehouse(amounts.name, updated.warehouse || 'kitchen');
    const { qty, price, sum, unit = 'шт' } = amounts;
    newItems.push({ ...(original?.name === name ? original : undefined), name, qty, price, sum, unit, warehouse: warehouse || 'kitchen' });
  }

  if (unrecognized.length && (newItems.length || unrecognized.some(line => /^\d+[.)]\s/.test(line)))) {
    return refuse(`Не удалось разобрать строку «${unrecognized[0].slice(0, 120)}». Исправьте её и отправьте весь список снова.`);
  }
  if (newItems.length > 0) {
    updated.items = newItems;
    return {
      success: true,
      data: updated,
      message: `✅ Накладная успешно обновлена (${newItems.length} позиций).`
    };
  }
  return unknownFormat();
}

function unknownFormat(): ParseEditResult {
  return {
    success: false,
    message:
      'Не удалось распознать формат команды.\n\n' +
      'Примеры команд:\n' +
      '• 1: 15 * 600 — изменить строку 1 (кол-во * цена)\n' +
      '• 1: 12 кг или 1: цена 650 — изменить только одно значение\n' +
      '• 1: 4*6.5кг * 250 — формула веса (4 кор. по 6.5 кг)\n' +
      '• 1: 18.5кг = 7400 — расчет цены из общей суммы\n' +
      '• 1: 380г = 180 — автоматический перевод грамм в кг\n' +
      '• 1 склад хоз — перевести строку на Хоз склад\n' +
      '• удалить 2 — удалить строку 2\n' +
      '• + Сыр 2 * 350 — добавить позицию\n' +
      '• поставщик: Название — сменить поставщика'
  };
}

export interface CaptionOverrides {
  warehouse?: WarehouseType;
  supplier?: string;
}

/**
 * Explicit overrides a user can write in a photo caption:
 * "хоз" / "склад хоз" / "кухня" pick the warehouse, "Поставщик: X" sets the supplier.
 */
export function parseCaptionOverrides(caption?: string): CaptionOverrides {
  const trimmed = caption?.trim();
  if (!trimmed) return {};
  const normalized = normalizeClassifierText(trimmed);
  const overrides: CaptionOverrides = {};

  if (/(?:^|\s)(хоз\s*склад|склад\s*хоз|хозтовары|хоз|household)(?:$|\s)/i.test(normalized)) {
    overrides.warehouse = 'household';
  } else if (/(?:^|\s)(склад\s*кухня|кухня|kitchen)(?:$|\s)/i.test(normalized) && !normalized.includes('хоз')) {
    overrides.warehouse = 'kitchen';
  }

  const supplier = trimmed.match(/^поставщик\s*[:\-–]?\s*(.+)$/im)?.[1]?.trim();
  if (supplier) overrides.supplier = supplier;

  return overrides;
}

/** Applies caption overrides in place. A household override also moves kitchen lines to household. */
export function applyCaptionOverrides(data: InvoiceData, overrides: CaptionOverrides): void {
  if (overrides.warehouse === 'household') {
    data.warehouse = 'household';
    for (const item of data.items) {
      if (!item.warehouse || item.warehouse === 'kitchen') item.warehouse = 'household';
    }
  } else if (overrides.warehouse === 'kitchen') {
    data.warehouse = 'kitchen';
  }
  if (overrides.supplier) data.supplier = overrides.supplier;
}
