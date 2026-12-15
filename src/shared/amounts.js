// Правила сумм накладной. Один файл для сервера (TypeScript) и Mini App (браузер):
// без импортов и без Node API, поэтому сервер отдаёт его как /amounts.js.

const moneyFormatter = new Intl.NumberFormat('en', { useGrouping: false, maximumFractionDigits: 2 });

/** Округление до копеек. */
export function roundMoney(amount) {
  return Number(moneyFormatter.format(amount));
}

/** Сумма строки: записанная сумма, а если её нет — количество × цена. */
export function lineSum(item) {
  return roundMoney(item.sum || (item.qty || 0) * (item.price || 0));
}

/** Поставщик мог округлить сумму строки до рубля, в том числе вниз на полрубля. */
export function isRoundedReceiptSum(item) {
  if (!(item.qty > 0 && item.price > 0 && item.sum > 0 && Number.isInteger(item.sum))) return false;
  const difference = Math.abs(item.sum - roundMoney(item.qty * item.price));
  return difference > 0 && difference <= 0.5;
}

/** Записанная сумма расходится с количеством × цена и это не округление до рубля. */
export function hasAmountConflict(item) {
  return item.sum > 0 && lineSum(item) !== roundMoney(item.qty * item.price) && !isRoundedReceiptSum(item);
}

/** Итог накладной: сумма строк, каждая округлена до копеек. */
export function invoiceTotal(data) {
  return roundMoney((data.items || []).reduce((acc, item) => acc + lineSum(item), 0));
}
