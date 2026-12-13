import { InvoiceData, InvoiceItem, HistoricalComparison } from '../types/index.js';
import { DailyStats } from '../db/invoices.repo.js';
import { isLocalStandInId } from '../iiko/stand-in-ids.js';
import type { CatalogProduct } from '../iiko/matcher.js';
import { classifyItemWarehouse } from '../workflow/warehouse-classifier.js';
import { currentPackageConversion, currentPackageSuggestion, hasAmountConflict, lineSum } from '../workflow/invoice-rules.js';

const tableAmount = new Intl.NumberFormat('ru-RU', { useGrouping: false, maximumFractionDigits: 2 });
const tableQuantity = new Intl.NumberFormat('ru-RU', { useGrouping: false, maximumFractionDigits: 6 });
const ocrInvoiceLabels = { date: 'дата', supplier: 'поставщик', supplier_invoice_number: 'номер накладной поставщика', total_written: 'итог на фото', items: 'полнота списка позиций' };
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

function formatTableRow(index: number, item: InvoiceItem, itemSum: number): string {
  const num = (index + 1).toString().padEnd(2, ' ');
  let name = item.name.length > 17 ? item.name.substring(0, 15) + '..' : item.name;
  name = name.padEnd(17, ' ');

  const unit = item.unit || 'шт';
  const qtyVal = tableQuantity.format(item.qty);
  const qtyStr = `${qtyVal} ${unit}`.padEnd(9, ' ');

  const price = tableAmount.format(item.price).padStart(6, ' ');
  const sum = tableAmount.format(itemSum).padStart(7, ' ');

  return `${num} ${name} ${qtyStr} ${price} ${sum}`;
}

export function formatInvoiceMessage(
  invoiceId: number,
  data: InvoiceData,
  comparison: HistoricalComparison,
  products: readonly CatalogProduct[] = []
): string {
  const kitchenItems: Array<{ item: InvoiceItem; index: number }> = [];
  const householdItems: Array<{ item: InvoiceItem; index: number }> = [];

  for (let i = 0; i < data.items.length; i++) {
    const item = data.items[i];
    const wh = item.warehouse || classifyItemWarehouse(item.name, undefined, data.warehouse || 'kitchen');
    if (wh === 'household') {
      householdItems.push({ item, index: i });
    } else {
      kitchenItems.push({ item, index: i });
    }
  }

  const isMixed = kitchenItems.length > 0 && householdItems.length > 0;
  const isHousehold = !isMixed && (data.warehouse === 'household' || householdItems.length > 0);
  const whIcon = isMixed ? '🍽+🏠' : (isHousehold ? '🏠' : '🍽');
  const whName = isMixed
    ? '🍽 <b>Кухня</b> + 🏠 <b>Хоз склад</b> <i>(смешанная)</i>'
    : `<b>${escapeHtml(isHousehold ? 'Хоз склад' : 'Склад Кухня')}</b>`;

  const lines: string[] = [
    `📋 <b>Накладная #${invoiceId}</b>`,
    ...(data.supplier_invoice_number ? [`<b>Номер поставщика:</b> <code>${escapeHtml(data.supplier_invoice_number)}</code>`] : []),
    `📅 <b>Дата:</b> <code>${escapeHtml(data.date || 'Не указана')}</code>  |  🚛 <b>Поставщик:</b> <code>${escapeHtml(data.supplier || 'Не указан')}</code>`,
    `🏭 <b>Склад:</b> ${whName}`,
    ''
  ];

  const ocrHeader = (data.ocr_uncertain_fields ?? []).map(field => ocrInvoiceLabels[field]);
  const conflicts = data.items.flatMap((item, i) => hasAmountConflict(item) ? [i + 1] : []);
  if (conflicts.length) lines.push(`⚠️ Сумма не совпадает с количеством × ценой в строках №${conflicts.join(', ')}. Исправьте количество или цену.\n`);
  const ocrRows = data.items.flatMap((item, index) => item.ocr_uncertain_fields?.length
    ? [`№${index + 1} — ${item.ocr_uncertain_fields.map(field => ocrItemLabels[field]).join(', ')}`] : []);
  const review = [...ocrHeader, ...ocrRows.slice(0, 6)];
  if (ocrRows.length > 6) review.push(`ещё позиций: ${ocrRows.length - 6}`);
  if (review.length) lines.push(`⚠️ <b>Сверка с фото</b>\n${escapeHtml(review.join(' · '))}\n`);

  if (data.items.length) {
    const catalogRows = data.items.flatMap((item, index) => {
      const name = item.iiko_product_name?.trim();
      if (!name || !item.iiko_product_id || isLocalStandInId(item.iiko_product_id)) return [];
      return [`№${index + 1} — ${escapeHtml(name)}`];
    });
    const catalogSummary = catalogRows.slice(0, 5);
    if (catalogRows.length > 5) catalogSummary.push(`Ещё сопоставлено: ${catalogRows.length - 5}`);
    const unmatchedCount = data.items.length - catalogRows.length;
    if (unmatchedCount) catalogSummary.push(`⚠️ Позиций без привязки: ${unmatchedCount}`);
    lines.push(`<b>Номенклатура iiko</b>\n${catalogSummary.join('\n')}\n`);
  }

  if (products.length) {
    const catalog = new Map(products.map(product => [product.id, product]));
    const options = data.items.flatMap((item, index) => {
      const id = item.iiko_product_id;
      if (!id || isLocalStandInId(id) || currentPackageConversion(item, data.supplier)) return [];
      const product = catalog.get(id);
      if (!product?.unit || product.isDeleted || !product.containers?.length) return [];
      const unit = escapeHtml(product.unit);
      const labels = product.containers.slice(0, 3).map(c =>
        `${escapeHtml(c.name)} · ${tableQuantity.format(c.count)} ${unit}`);
      if (product.containers.length > 3) labels.push(`ещё ${product.containers.length - 3}`);
      return [`№${index + 1} — ${labels.join(' / ')}`];
    });
    if (options.length) {
      const shown = options.slice(0, 5);
      if (options.length > 5) shown.push(`Ещё позиций с тарой в Mini App — ${options.length - 5}`);
      lines.push(`<b>Тара iiko на выбор</b>\n${shown.join('\n')}\n<i>Для выбора отправьте «тара» и номер строки.</i>\n`);
    }
  }

  const prices = data.items.flatMap((item, index) => {
    const price = item.supplier_price;
    if (!price || price.productId !== item.iiko_product_id || price.supplier !== data.supplier) return [];
    if (price.calculatedQty) return [`№${index + 1} · проверьте количество по сумме и цене, цена совпала с поставкой от ${escapeHtml(price.date)}`];
    const now = item.package_conversion ? lineSum(item) / item.package_conversion.sourceQty : item.price;
    if (!price.filled && (item.package_conversion?.sourceUnit || item.unit) !== price.unit) return [];
    if (!price.filled && Math.abs(now - price.price) < 0.005) return [];
    return [`№${index + 1} · ${price.filled ? '⚠️ проверьте подставленную цену' : 'ранее'} ${tableAmount.format(price.price)} ₽/${escapeHtml(price.unit)} (${escapeHtml(price.date)})`];
  });
  if (prices.length) lines.push(`<b>Цены поставщика</b>\n${prices.slice(0, 6).join('\n')}\n`);
  const packageRows = data.items.flatMap((item, index) => {
    const p = currentPackageConversion(item, data.supplier);
    if (!p) return [];
    const source = p.containerId ? `тара iiko «${escapeHtml(p.containerName || '')}» · ` : '';
    return [`№${index + 1} — ${source}${tableQuantity.format(p.sourceQty)} ${escapeHtml(p.sourceUnit)} × ${tableQuantity.format(p.unitsPerPackage)} ${p.targetUnit} = ${tableQuantity.format(item.qty)} ${p.targetUnit}`];
  });
  if (packageRows.length) {
    const shown = packageRows.slice(0, 5);
    if (packageRows.length > 5) shown.push(`Ещё пересчитано: ${packageRows.length - 5}`);
    const title = data.items.some(item => item.package_conversion?.containerId) ? 'Тара и фасовка' : 'Фасовка поставщика';
    lines.push(`<b>${title}</b>\n${shown.join('\n')}\n`);
  }
  const suggestedPacks = data.items.flatMap((item, index) => {
    const pack = currentPackageSuggestion(item, data.supplier);
    if (!pack) return [];
    const amount = tableQuantity.format(pack.unitsPerPackage);
    return [`№${index + 1} — 1 ${escapeHtml(pack.sourceUnit)} = ${amount} ${pack.targetUnit}. Применить в чате: <code>фасовка ${index + 1}: ${amount} ${pack.targetUnit}</code>`];
  });
  if (suggestedPacks.length) {
    const shown = suggestedPacks.slice(0, 5);
    if (suggestedPacks.length > 5) shown.push(`Ещё предложений: ${suggestedPacks.length - 5}`);
    lines.push(`<b>Фасовка по одной подтверждённой накладной</b>\n${shown.join('\n')}\n`);
  }

  // Duplicate warning
  if (comparison.isDuplicate) {
    lines.push(
      `⚠️ <b>ВНИМАНИЕ: Возможный дубликат!</b>\nНакладная от этого поставщика за эту дату уже загружена (ранее ID #${comparison.duplicateInvoiceId}).\n`
    );
  }

  let calcTotal = 0;
  const tableLines: string[] = [];

  if (isMixed) {
    // 1. Kitchen Block
    let kitchenSum = 0;
    tableLines.push('🍽 Склад Кухня (продукты):');
    tableLines.push('#  Наименование        Кол-во     Цена   Сумма');
    tableLines.push('──────────────────────────────────────────────');

    const shouldCompactKitchen = kitchenItems.length > 16;
    const kitchenHeadCount = shouldCompactKitchen ? 10 : kitchenItems.length;
    const kitchenTailCount = shouldCompactKitchen ? 2 : 0;

    for (let i = 0; i < kitchenItems.length; i++) {
      const { item, index } = kitchenItems[i];
      const itemSum = lineSum(item);
      kitchenSum += itemSum;

      if (!shouldCompactKitchen || i < kitchenHeadCount || i >= kitchenItems.length - kitchenTailCount) {
        tableLines.push(formatTableRow(index, item, itemSum));
      } else if (i === kitchenHeadCount) {
        tableLines.push(`... и еще ${kitchenItems.length - kitchenHeadCount - kitchenTailCount} поз. (см. в Mini App) ...`);
      }
    }

    tableLines.push('──────────────────────────────────────────────');
    tableLines.push(`   Подытог Кухня:               ${tableAmount.format(kitchenSum).padStart(8, ' ')}`);
    tableLines.push('');

    // 2. Household Block
    let houseSum = 0;
    tableLines.push('🏠 Хоз склад (хозтовары):');
    tableLines.push('#  Наименование        Кол-во     Цена   Сумма');
    tableLines.push('──────────────────────────────────────────────');

    const shouldCompactHouse = householdItems.length > 16;
    const houseHeadCount = shouldCompactHouse ? 10 : householdItems.length;
    const houseTailCount = shouldCompactHouse ? 2 : 0;

    for (let i = 0; i < householdItems.length; i++) {
      const { item, index } = householdItems[i];
      const itemSum = lineSum(item);
      houseSum += itemSum;

      if (!shouldCompactHouse || i < houseHeadCount || i >= householdItems.length - houseTailCount) {
        tableLines.push(formatTableRow(index, item, itemSum));
      } else if (i === houseHeadCount) {
        tableLines.push(`... и еще ${householdItems.length - houseHeadCount - houseTailCount} поз. (см. в Mini App) ...`);
      }
    }

    calcTotal = kitchenSum + houseSum;
    tableLines.push('──────────────────────────────────────────────');
    tableLines.push(`   Подытог Хоз склад:           ${tableAmount.format(houseSum).padStart(8, ' ')}`);
    tableLines.push('══════════════════════════════════════════════');
    tableLines.push(`   ОБЩИЙ ИТОГ:                  ${tableAmount.format(calcTotal).padStart(8, ' ')}`);
  } else {
    // Single Monospace Table
    tableLines.push('#  Наименование        Кол-во     Цена   Сумма');
    tableLines.push('──────────────────────────────────────────────');

    const shouldCompact = data.items.length > 22;
    const headCount = shouldCompact ? 14 : data.items.length;
    const tailCount = shouldCompact ? 3 : 0;

    for (let i = 0; i < data.items.length; i++) {
      const item = data.items[i];
      const itemSum = lineSum(item);
      calcTotal += itemSum;

      if (!shouldCompact || i < headCount || i >= data.items.length - tailCount) {
        tableLines.push(formatTableRow(i, item, itemSum));
      } else if (i === headCount) {
        tableLines.push(`... и еще ${data.items.length - headCount - tailCount} поз. (см. в Mini App) ...`);
      }
    }

    tableLines.push('──────────────────────────────────────────────');
    tableLines.push(`               ИТОГО:           ${tableAmount.format(calcTotal).padStart(8, ' ')}`);
  }

  lines.push(`<pre>${escapeHtml(tableLines.join('\n'))}</pre>`);

  // Math discrepancy
  if (comparison.mathDiscrepancy && data.total_written != null) {
    lines.push(
      `⚠️ <b>Расхождение в сумме!</b>\nНа чеке написано от руки: <b>${tableAmount.format(data.total_written)} ₽</b>, а сумма позиций: <b>${tableAmount.format(calcTotal)} ₽</b> (разница: ${tableAmount.format(comparison.discrepancyDiff)} ₽).`
    );
  }

  // Unit / Packaging Anomalies
  const anomalies = comparison.priceComparisons.filter(c => c.isAnomaly && c.anomalyMessage);
  if (anomalies.length > 0) {
    const anomalyLines: string[] = ['🔍 <b>Внимание: проверка фасовки / тары:</b>'];
    for (const a of anomalies) {
      anomalyLines.push(`⚠️ <b>${escapeHtml(a.name)}</b>: ${escapeHtml(a.anomalyMessage || '')}`);
    }
    if (anomalies.length >= 2) {
      lines.push(`<blockquote expandable>\n${anomalyLines.join('\n')}\n</blockquote>`);
    } else {
      lines.push('\n' + anomalyLines.join('\n'));
    }
  }

  // Price history insights (excluding anomalies already reported if needed, or including trends)
  const changedPrices = comparison.priceComparisons.filter(c => (c.trend === 'up' || c.trend === 'down') && !c.isAnomaly);
  if (changedPrices.length > 0) {
    const priceLines: string[] = ['📊 <b>Сверка с предыдущими ценами:</b>'];
    for (const cp of changedPrices) {
      const uStr = cp.currentUnit ? `/${cp.currentUnit}` : '';
      if (cp.trend === 'up') {
        priceLines.push(
          `🔺 <b>${escapeHtml(cp.name)}</b>: <b>${cp.currentPrice} ₽${uStr}</b> (+${cp.deltaRub} ₽ / +${cp.deltaPercent}% к ${escapeHtml(cp.previousDate || 'прошлому разу')})`
        );
      } else if (cp.trend === 'down') {
        priceLines.push(
          `🔻 <b>${escapeHtml(cp.name)}</b>: <b>${cp.currentPrice} ₽${uStr}</b> (${cp.deltaRub} ₽ / ${cp.deltaPercent}% к ${escapeHtml(cp.previousDate || 'прошлому разу')})`
        );
      }
    }
    if (changedPrices.length >= 2) {
      lines.push(`<blockquote expandable>\n${priceLines.join('\n')}\n</blockquote>`);
    } else {
      lines.push('\n' + priceLines.join('\n'));
    }
  }

  // Model indicator
  if (data.model_used) {
    const isEscalated = data.model_used.includes('эскалация');
    const badge = isEscalated ? '⚡️' : '🤖';
    lines.push(`\n${badge} <i>Модель: ${escapeHtml(data.model_used)}</i>`);
  }

  return clampTelegramHtml(lines.join('\n'));
}

export function formatDailyStats(stats: DailyStats): string {
  if (stats.totalInvoices === 0) {
    return `📊 <b>Отчет за ${escapeHtml(stats.date)}:</b>\n\nЗа сегодня накладных ещё не поступало.`;
  }

  const lines = [
    `📊 <b>Сводный отчет за ${escapeHtml(stats.date)}:</b>`,
    '',
    `🧾 Всего накладных: <b>${stats.totalInvoices}</b>`,
    `💰 Общая сумма закупок: <b>${stats.totalSpend.toLocaleString('ru-RU')} ₽</b>`,
    `   🍽 Кухня (продукты): <b>${stats.kitchenSpend.toLocaleString('ru-RU')} ₽</b>`,
    `   🏠 Хоз склад: <b>${stats.householdSpend.toLocaleString('ru-RU')} ₽</b>`,
    ''
  ];

  if (stats.suppliers.length > 0) {
    const suppLines = ['🚛 <b>Поставщики за сегодня:</b>'];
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

  return lines.join('\n');
}
