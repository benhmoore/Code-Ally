/**
 * Mark where harness-delivered text starts and ends. Providers place adjacent
 * messages in one user turn, so text without its own boundary reads as part of
 * whatever the user typed next to it.
 */
export function fenceText(tag: string, attributes: Record<string, string>, body: string): string {
  const attrs = Object.entries(attributes)
    .map(([name, value]) => ` ${name}="${value.replace(/["<>\r\n]/g, '_')}"`)
    .join('');
  // The body is untrusted output; it must not be able to close its own fence.
  const safe = body.replaceAll(`</${tag}`, `<\\/${tag}`);
  return `<${tag}${attrs}>\n${safe}\n</${tag}>`;
}
