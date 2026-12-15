import type { InvoiceData, InvoiceItem } from '../types/index.js';

export function roundMoney(amount: number): number;
export function lineSum(item: Pick<InvoiceItem, 'qty' | 'price' | 'sum'>): number;
export function isRoundedReceiptSum(item: InvoiceItem): boolean;
export function hasAmountConflict(item: InvoiceItem): boolean;
export function invoiceTotal(data: Pick<InvoiceData, 'items'>): number;
