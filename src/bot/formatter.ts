import { InvoiceData, InvoiceItem, HistoricalComparison, WarehouseType } from '../types/index.js';
import { DailyStats } from '../db/invoices.repo.js';
import type { QualityReport } from '../workflow/quality-report.js';
import { isLocalStandInId } from '../iiko/stand-in-ids.js';
import { checkUnitMismatch, getUnitCategory, normalizeIikoName, type CatalogProduct } from '../iiko/matcher.js';
import { classifyItemWarehouse } from '../workflow/warehouse-classifier.js';
import { invoiceDateIssue } from '../workflow/invoice-date.js';
import { currentPackageConversion, currentPackageOptions, currentPackageSuggestion, hasAmountConflict, invoiceTotal, lineSum, openBlankItems } from '../workflow/invoice-rules.js';

const ocrInvoiceLabels = { date: 'дата', supplier: 'поставщик', supplier_invoice_number: 'номер накладной поставщика', total_written: 'итог на фото' };
const ocrItemLabels = { name: 'наименование', qty: 'количество', unit: 'единица', price: 'цена', sum: 'сумма' };

export function escapeHtml(str: any): string {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Safely balances unclosed Telegram HTML tags and guarantees message length <= 4096 characters.
 */
export function clampTelegramHtml(html: string, maxLen = 4000): string {
  // With the default length the full Telegram limit is used; a smaller maxLen leaves room for appended text.
  const limit = maxLen >= 4000 ? 4096 : maxLen;
  if (html.length <= limit) {
    return html;
  }

  const truncatedNotice = '\n\n✂️ <i>[Список сокращен: откройте Mini App для полной версии]</i>';
  let sliced = html.slice(0, maxLen - truncatedNotice.length);

  // If sliced in the middle of a tag like "<pre", remove the partial tag
  const lastLt = sliced.lastIndexOf('<');
  const lastGt = sliced.lastIndexOf('>');
  if (lastLt > lastGt) {
    sliced = sliced.slice(0, lastLt);
  }

  // If sliced in the middle of an HTML entity like "&amp", remove the partial entity
  sliced = sliced.replace(/&[a-zA-Z0-9#]*$/, '');

  // Balance tags
  const openTags: string[] = [];
  const tagRegex = /<\/?([a-zA-Z0-9]+)(?:\s+[^>]*)?>/g;
  let match: RegExpExecArray | null;

  while ((match = tagRegex.exec(sliced)) !== null) {
    const fullTag = match[0];
    const tagName = match[1].toLowerCase();
    if (fullTag.startsWith('</')) {
      const lastIdx = openTags.lastIndexOf(tagName);
      if (lastIdx !== -1) {
        openTags.splice(lastIdx, 1);
      }
    } else if (!fullTag.endsWith('/>')) {
      openTags.push(tagName);
    }
  }

  // Close remaining open tags in reverse order
  let closingTags = '';
  for (let i = openTags.length - 1; i >= 0; i--) {
    closingTags += `</${openTags[i]}>`;
  }

  return sliced + closingTags + truncatedNotice;
}

const MAX_CHECKS = 10;
/** A longer list is folded into an expandable quote. */
const FOLD_AFTER = 8;
const FOLD_SENT_AFTER = 3;
/** Leaves room under the Telegram limit for the send status appended to the card. */
const CARD_BUDGET = 3400;

const money = (value: number) => value.toLocaleString('ru-RU', { maximumFractionDigits: 2 });
const quantity = (value: number) => value.toLocaleString('ru-RU', { maximumFractionDigits: 6 });
const numbers = (indexes: number[]) => indexes.map(index => `№${index + 1}`).join(', ');
const bareName = (name: string) => name.replace(/\|[^|]*\|/g, '').replace(/\*/g, '').trim();

function itemWarehouse(item: InvoiceItem, data: InvoiceData): WarehouseType {
  return item.warehouse || classifyItemWarehouse(item.name, undefined, data.warehouse || 'kitchen');
}

/** The catalog product a line is bound to; stand-in ids do not count. */
function boundName(item: InvoiceItem): string | undefined {
  const name = item.iiko_product_name?.trim();
  return name && item.iiko_product_id && !isLocalStandInId(item.iiko_product_id) ? name : undefined;
}

const MAX_BLANK_NAMES = 10;

/** Everything the user should look at before sending, most serious first. */
function cardChecks(
  data: InvoiceData, comparison: HistoricalComparison, products: readonly CatalogProduct[], total: number, now?: Date
): string[] {
  const checks: string[] = [];
  const dateIssue = invoiceDateIssue(data.date, now);
  if (dateIssue) checks.push(escapeHtml(dateIssue));
  if (comparison.isDuplicate) {
    checks.push(`Возможный дубль накладной #${comparison.duplicateInvoiceId}: тот же поставщик и дата`);
  }
  if (comparison.mathDiscrepancy && data.total_written != null) {
    checks.push(`На чеке ${money(data.total_written)} ₽, по строкам ${money(total)} ₽ (разница ${money(comparison.discrepancyDiff)} ₽)`);
  }
  if (data.ocr_uncertain_fields?.includes('items')) checks.push('Возможно, пропущена строка, сверьте список с фото');
  const blank = openBlankItems(data);
  if (blank.length) {
    const more = blank.length > MAX_BLANK_NAMES ? ` и ещё ${blank.length - MAX_BLANK_NAMES}` : '';
    checks.push(`Без количества, не добавлены: ${escapeHtml(blank.slice(0, MAX_BLANK_NAMES).join(', '))}${more}`);
  }
  data.items.forEach((item, index) => {
    if (hasAmountConflict(item)) {
      checks.push(`№${index + 1}: сумма ${money(lineSum(item))} ₽, а ${quantity(item.qty)} × ${money(item.price)} = ${money(item.qty * item.price)} ₽`);
    }
  });

  const catalog = new Map(products.map(product => [product.id, product]));
  data.items.forEach((item, index) => {
    const product = boundName(item) ? catalog.get(item.iiko_product_id!) : undefined;
    if (!product?.unit || product.isDeleted || currentPackageConversion(item, data.supplier)) return;
    if (!checkUnitMismatch(item.unit, product.unit).mismatch) return;
    const unit = escapeHtml(product.unit);
    const options = currentPackageOptions(item, data.supplier);
    if (options) {
      const sizes = options.units.map(units => `${quantity(units)} ${options.targetUnit}`);
      checks.push(`№${index + 1}: у поставщика были разные фасовки: ${sizes.join(' или ')}. Ответьте «фасовка ${index + 1}: ${sizes[0]}»`);
      return;
    }
    const tare = (product.containers || []).slice(0, 3)
      .map(c => `${escapeHtml(c.name)} · ${quantity(c.count)} ${unit}`);
    if ((product.containers?.length || 0) > 3) tare.push(`ещё ${product.containers!.length - 3}`);
    checks.push(`№${index + 1}: в iiko учёт в ${unit}, в накладной ${escapeHtml(item.unit || '')}. ` + (tare.length
      ? `Тара: ${tare.join(' / ')} — отправьте «тара ${index + 1}»`
      : ['weight', 'volume'].includes(getUnitCategory(product.unit))
        ? `Сколько ${unit} в одной ${escapeHtml(item.unit || '')}? Ответьте «фасовка ${index + 1}: … ${unit}»`
        : 'Исправьте единицу и количество'));
  });

  const guess = data.supplier_guess;
  if (guess && guess.name === data.supplier) {
    const paper = guess.recognized && guess.recognized !== 'Не указан' ? `на фото «${escapeHtml(guess.recognized)}»` : 'на фото не прочитан';
    checks.push(`Поставщик подставлен, проверьте: ${paper}${guess.source === 'items' ? ', выбран по товарам' : ''}`);
  }
  data.items.forEach((item, index) => {
    const pack = currentPackageConversion(item, data.supplier);
    if (!pack?.guess) return;
    const source = { history: 'по прошлой накладной', price: `цена за ${pack.targetUnit} не похожа на прошлую`, container: 'тара iiko', name: 'из названия' }[pack.guess];
    checks.push(`№${index + 1}: подставлено 1 ${escapeHtml(pack.sourceUnit)} = ${quantity(pack.unitsPerPackage)} ${pack.targetUnit}, проверьте (${source})`);
  });

  const unmatched = data.items.flatMap((item, index) => boundName(item) ? [] : [index]);
  if (unmatched.length) checks.push(`Нет привязки к iiko: ${numbers(unmatched)}`);

  data.items.forEach((item, index) => {
    const price = item.supplier_price;
    if (!price || price.productId !== item.iiko_product_id || price.supplier !== data.supplier) return;
    if (price.calculatedQty) {
      checks.push(`№${index + 1}: проверьте количество по сумме и цене, цена взята из поставки ${escapeHtml(price.date)}`);
    } else if (price.filled) {
      checks.push(`№${index + 1}: проверьте подставленную цену ${money(price.price)} ₽/${escapeHtml(price.unit)} от ${escapeHtml(price.date)}`);
    }
  });

  const photo: string[] = (data.ocr_uncertain_fields ?? []).flatMap(field =>
    field === 'items' || (field === 'supplier' && guess) ? [] : [ocrInvoiceLabels[field]]);
  const photoRows = data.items.flatMap((item, index) => item.ocr_uncertain_fields?.length
    ? [`№${index + 1} — ${item.ocr_uncertain_fields.map(field => ocrItemLabels[field]).join(', ')}`] : []);
  photo.push(...photoRows.slice(0, 6));
  if (photoRows.length > 6) photo.push(`ещё позиций: ${photoRows.length - 6}`);
  if (photo.length) checks.push(`Сверка с фото: ${escapeHtml(photo.join(' · '))}`);

  for (const anomaly of comparison.priceComparisons) {
    if (anomaly.isAnomaly && anomaly.anomalyMessage) {
      checks.push(`${escapeHtml(anomaly.name)}: ${escapeHtml(anomaly.anomalyMessage)}`);
    }
  }
  data.items.forEach((item, index) => {
    const pack = currentPackageSuggestion(item, data.supplier);
    if (!pack) return;
    const amount = quantity(pack.unitsPerPackage);
    checks.push(`№${index + 1}: раньше 1 ${escapeHtml(pack.sourceUnit)} = ${amount} ${pack.targetUnit}. Применить: <code>фасовка ${index + 1}: ${amount} ${pack.targetUnit}</code>`);
  });
  return checks;
}

const MAX_SUMMARY_CHECKS = 5;

/** What matters before sending, without the item list: the total and the open checks. */
export function formatInvoiceSummary(
  data: InvoiceData, comparison: HistoricalComparison, products: readonly CatalogProduct[] = [], now?: Date
): string {
  const total = invoiceTotal(data);
  const checks = cardChecks(data, comparison, products, total, now);
  const lines = [`Итого <b>${money(total)} ₽</b> · позиций: ${data.items.length}`];
  if (checks.length) {
    lines.push('⚠️ <b>Проверьте</b>', ...checks.slice(0, MAX_SUMMARY_CHECKS).map(check => `• ${check}`));
    if (checks.length > MAX_SUMMARY_CHECKS) lines.push(`• ещё замечаний: ${checks.length - MAX_SUMMARY_CHECKS}, все видны в карточке`);
  }
  return lines.join('\n');
}

/** One line per item; sub-lines only when there is something to say about it. */
function itemLines(
  item: InvoiceItem, index: number, data: InvoiceData, comparison: HistoricalComparison, sent: boolean
): string {
  const lines = [`<b>${index + 1}.</b> ${escapeHtml(item.name)} — ${quantity(item.qty)} ${escapeHtml(item.unit || 'шт')} × ${money(item.price)} = <b>${money(lineSum(item))} ₽</b>`];
  const note = (text: string) => lines.push(`   ↳ ${text}`);

  const name = boundName(item);
  if (name && normalizeIikoName(name) !== normalizeIikoName(item.name)) note(`iiko: ${escapeHtml(bareName(name))}`);

  const pack = currentPackageConversion(item, data.supplier);
  if (pack) {
    const source = pack.containerId ? `тара iiko «${escapeHtml(pack.containerName || '')}» · ` : '';
    note(`${source}${quantity(pack.sourceQty)} ${escapeHtml(pack.sourceUnit)} × ${quantity(pack.unitsPerPackage)} ${pack.targetUnit} = ${quantity(item.qty)} ${pack.targetUnit}`);
  }
  if (sent) return lines.join('\n');

  const change = comparison.priceComparisons.find(c => c.name === item.name && c.currentPrice === item.price);
  const price = item.supplier_price;
  if (change && !change.isAnomaly && (change.trend === 'up' || change.trend === 'down')) {
    const sign = change.trend === 'up' ? '+' : '';
    note(`${change.trend === 'up' ? '🔺' : '🔻'} ${sign}${money(change.deltaRub!)} ₽ (${sign}${money(change.deltaPercent!)}%) к ${escapeHtml(change.previousDate || 'прошлому разу')}`);
  } else if (price && !change?.isAnomaly && !price.filled && !price.calculatedQty
    && price.productId === item.iiko_product_id && price.supplier === data.supplier) {
    const now = item.package_conversion ? lineSum(item) / item.package_conversion.sourceQty : item.price;
    if ((item.package_conversion?.sourceUnit || item.unit) === price.unit && Math.abs(now - price.price) >= 0.005) {
      note(`ранее ${money(price.price)} ₽/${escapeHtml(price.unit)} (${escapeHtml(price.date)})`);
    }
  }
  return lines.join('\n');
}

export function formatInvoiceMessage(
  invoiceId: number,
  data: InvoiceData,
  comparison: HistoricalComparison,
  products: readonly CatalogProduct[] = [],
  { sent = false, now }: { sent?: boolean; now?: Date } = {}
): string {
  const total = invoiceTotal(data);
  const groups = (['kitchen', 'household'] as const).map(warehouse => ({
    warehouse,
    items: data.items.flatMap((item, index) => itemWarehouse(item, data) === warehouse ? [{ item, index }] : [])
  })).filter(group => group.items.length);
  const mixed = groups.length > 1;
  const household = !mixed && (groups[0]?.warehouse ?? data.warehouse) === 'household';

  const head = [
    `📋 <b>Накладная #${invoiceId}</b> · <b>${money(total)} ₽</b>`,
    `🚛 ${data.supplier && data.supplier !== 'Не указан' ? escapeHtml(data.supplier) : 'Поставщик не указан'}`,
    `📅 ${escapeHtml(data.date || 'дата не указана')}`
      + (data.supplier_invoice_number ? ` · № поставщика <code>${escapeHtml(data.supplier_invoice_number)}</code>` : ''),
    mixed ? '🍽 Склад Кухня + 🏠 Хоз склад (два черновика)' : household ? '🏠 Хоз склад' : '🍽 Склад Кухня'
  ];
  if (data.notes?.trim()) {
    head.push(`💬 ${escapeHtml(data.notes.trim())}`);
  }

  const checks = sent ? [] : cardChecks(data, comparison, products, total, now);
  if (checks.length) {
    head.push('', '⚠️ <b>Проверьте</b>', ...checks.slice(0, MAX_CHECKS).map(check => `• ${check}`));
    if (checks.length > MAX_CHECKS) head.push(`• ещё замечаний: ${checks.length - MAX_CHECKS}, все видны в редакторе`);
  }

  const tail = data.model_used
    ? `\n\n${data.model_used.includes('эскалация') ? '⚡️' : '🤖'} <i>Модель: ${escapeHtml(data.model_used)}</i>` : '';

  const rows: string[] = [];
  let room = CARD_BUDGET - head.join('\n').length - tail.length;
  let hidden = 0;
  for (const group of groups) {
    const title = !mixed ? '' : `${group.warehouse === 'household' ? '🏠 <b>Хоз склад</b>' : '🍽 <b>Склад Кухня</b>'} · ${money(invoiceTotal({ items: group.items.map(row => row.item) }))} ₽`;
    if (title) rows.push(...(rows.length ? [''] : []), title);
    for (const { item, index } of group.items) {
      const text = itemLines(item, index, data, comparison, sent);
      if (hidden || text.length + 1 > room) {
        hidden++;
        continue;
      }
      room -= text.length + 1;
      rows.push(text);
    }
  }
  if (hidden) rows.push(`…и ещё ${hidden} поз. — откройте редактор`);

  const list = rows.join('\n');
  const folded = data.items.length > (sent ? FOLD_SENT_AFTER : FOLD_AFTER);
  const body = list ? `\n\n${folded ? `<blockquote expandable>${list}</blockquote>` : list}` : '';
  return clampTelegramHtml(head.join('\n') + body + tail);
}

const FAILURE_LABELS = {
  recognition_failed: 'Модель не распознала накладную',
  send_no_connection: 'iiko не отвечала',
  send_rejected: 'iiko отклонила или накладная не прошла проверку',
  send_uncertain: 'Результат отправки был неизвестен',
  send_expired: 'Очередь не дождалась связи за 2 часа',
  update_failed: 'Не удалось изменить черновик'
};

function daysText(days: number): string {
  const word = days % 10 === 1 && days % 100 !== 11 ? 'день'
    : [2, 3, 4].includes(days % 10) && ![12, 13, 14].includes(days % 100) ? 'дня' : 'дней';
  return `${days} ${word}`;
}

const percent = (part: number, whole: number) => `${Math.round(part / whole * 100)}%`;

export function formatQualityReport(report: QualityReport): string {
  const lines = [`📈 <b>Качество и сбои за ${daysText(report.days)}</b>`, '', '<b>Накладные с фото</b>'];
  if (!report.recognized) {
    lines.push('За этот период их не было.');
  } else {
    lines.push(`Всего ${report.recognized} · отправлено ${report.sent} · отклонено ${report.rejected}`);
  }
  if (report.sent) {
    lines.push(`Отправлено без правок: <b>${report.clean} из ${report.sent}</b> (${percent(report.clean, report.sent)})`);
    if (report.corrected) {
      const fields = ([['наименование', report.name], ['количество', report.qty], ['цена', report.price], ['сумма', report.sum]] as const)
        .filter(([, count]) => count).map(([label, count]) => `${label} ${count}`);
      lines.push(`Исправлено строк: ${report.corrected} из ${report.lines} (${percent(report.corrected, report.lines)}): ${fields.join(', ')}`);
    }
    const other = [
      report.added ? `добавлено строк ${report.added}` : '', report.removed ? `удалено ${report.removed}` : '',
      report.supplierFixed ? `поставщик исправлен ${report.supplierFixed}` : '',
      report.dateFixed ? `дата исправлена ${report.dateFixed}` : ''
    ].filter(Boolean).join(' · ');
    if (other) lines.push(other[0].toUpperCase() + other.slice(1));
  }
  if (report.suppliers.length) {
    lines.push('', '<b>По поставщикам</b> (где больше всего правок)',
      ...report.suppliers.map(s => `• ${escapeHtml(s.supplier)}: ${s.corrected} из ${s.lines} строк`));
  }
  if (report.models.length > 1) {
    lines.push('', '<b>По моделям</b>', ...report.models.map(m => `• ${escapeHtml(m.model)}: без правок ${m.clean} из ${m.sent}`));
  }

  lines.push('', '<b>Сбои</b>');
  if (!report.failures.length) lines.push('Сбоев не было.');
  for (const failure of report.failures) {
    const count = failure.kind === 'recognition_failed' ? `${failure.events}`
      : `накладных ${failure.invoices}` + (failure.events > failure.invoices ? `, попыток ${failure.events}` : '');
    lines.push(`• ${FAILURE_LABELS[failure.kind]}: ${count}`);
    // A lost connection needs no explanation; the other failures do.
    if (failure.kind === 'send_no_connection') continue;
    for (const reason of failure.reasons) {
      const text = reason.text.length > 120 ? `${reason.text.slice(0, 117)}...` : reason.text;
      lines.push(`   — ${escapeHtml(text)}${reason.count > 1 ? ` (${reason.count})` : ''}`);
    }
  }
  if (report.since) lines.push(`<i>Учёт сбоев ведётся с ${report.since}</i>`);
  return clampTelegramHtml(lines.join('\n'));
}

export function formatDailyStats(stats: DailyStats, isToday = true): string {
  const day = escapeHtml(stats.date.replace(/^(\d{4})-(\d{2})-(\d{2})$/, '$3.$2.$1'));
  if (stats.totalInvoices === 0) {
    return `📊 <b>Сводка за ${day}:</b>\n\n${isToday ? 'За сегодня накладных ещё не поступало.' : 'За этот день накладных нет.'}`;
  }

  const lines = [
    `📊 <b>Сводка за ${day}:</b>`,
    '',
    `🧾 Всего накладных: <b>${stats.totalInvoices}</b>`,
    ...([['✅ В iiko', stats.sentCount], ['⏳ Не отправлены', stats.openCount], ['⚠️ Проверить в iiko', stats.reviewCount]] as const)
      .filter(([, count]) => count).map(([title, count]) => `   ${title}: <b>${count}</b>`),
    `💰 Общая сумма закупок: <b>${stats.totalSpend.toLocaleString('ru-RU')} ₽</b>`,
    `   🍽 Кухня (продукты): <b>${stats.kitchenSpend.toLocaleString('ru-RU')} ₽</b>`,
    `   🏠 Хоз склад: <b>${stats.householdSpend.toLocaleString('ru-RU')} ₽</b>`,
    ''
  ];

  if (stats.suppliers.length > 0) {
    const suppLines = ['🚛 <b>Поставщики:</b>'];
    let remaining = 3700 - lines.join('\n').length - suppLines[0].length;
    for (const supplier of stats.suppliers) {
      const line = `• <b>${escapeHtml(supplier.supplier)}</b>: ${supplier.count} накл. на <b>${supplier.total.toLocaleString('ru-RU')} ₽</b>`;
      if (line.length >= remaining) break;
      suppLines.push(line);
      remaining -= line.length + 1;
    }
    const hidden = stats.suppliers.length - (suppLines.length - 1);
    if (hidden) suppLines.push(`Ещё поставщиков: ${hidden}. Выгрузка позиций — /export.`);
    if (stats.suppliers.length >= 3) {
      lines.push(`<blockquote expandable>\n${suppLines.join('\n')}\n</blockquote>`);
    } else {
      lines.push(...suppLines);
    }
  }

  lines.push('', '<i>Накладные с этой датой и внесённые в этот день.</i>');
  return lines.join('\n');
}
