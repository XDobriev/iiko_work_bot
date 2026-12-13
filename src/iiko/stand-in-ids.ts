/**
 * Ids from older local Mini App suggestions. They do not exist in iiko.
 */
export function isLocalStandInId(id: string | undefined | null): boolean {
  return Boolean(id) && (id!.startsWith('known-') || id!.startsWith('map-'));
}
