/** What counts as the address of a server, wherever one is entered or read. */
export const ENDPOINT_RULE = 'Enter an http:// or https:// address without credentials, query or fragment';

/** The address as it is stored, or undefined when it cannot be one. */
export function parseEndpoint(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const url = new URL(value.trim());
    const plain = !url.username && !url.password && !url.search && !url.hash;
    return plain && ['http:', 'https:'].includes(url.protocol) ? value.trim().replace(/\/+$/, '') : undefined;
  } catch {
    return undefined;
  }
}
