/**
 * Ids invented by IikoInvoiceSync.localCatalog() for Mini App hints when iiko is
 * unavailable. They do not exist in iiko: never send them or remember them in mappings.
 */
export function isLocalStandInId(id: string | undefined | null): boolean {
  return Boolean(id) && (id!.startsWith('known-') || id!.startsWith('map-'));
}
