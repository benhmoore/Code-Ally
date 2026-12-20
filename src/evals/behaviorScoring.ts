/** Recognize common active and passive descriptions of an HTTP 404. */
export function describesNotFound(text: string): boolean {
  return /\b(?:not (?:be )?found|(?:can(?: ?not|['’]t)|(?:could|did)(?: not|n['’]t)) (?:find|locate)|(?:resource|page|file|url) (?:does(?: not|n['’]t) exist|is missing))\b/i.test(text);
}
