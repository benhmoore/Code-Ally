import { redactSensitiveConfigCommandsInText } from '../config/configCommandPrivacy.js';

const REDACTED = '[REDACTED]';

/** What a credential is called, also at the end of a longer name such as `GITHUB_TOKEN`. */
const SECRET_NAME = '(?:api[_-]?key|authorization|(?:\\b|[_-]|access|refresh|auth|session)token|password|passwd|private[_-]?key|secret(?:[_-]?(?:access[_-]?)?key)?)';
/**
 * A name, `=` or `:`, and a value up to its closing quote or the end of the
 * word. In JSON the name has quotes too, which are escaped in JSON that is a
 * string itself.
 */
const SECRET_FIELD = new RegExp(
  `(${SECRET_NAME}(\\\\*["'])?\\s*[=:]\\s*)`
  + `(?:(\\\\*["'])[^\\r\\n]+?(?<!\\\\)\\3|(\\\\*["'])?(?!(?:null|true|false)\\b)(?:(?:Basic|Bearer|Digest|Token)\\s+)?[^\\s,"'{}[\\]\\\\]+)`,
  'gi',
);
/** Keys that can be told by how they begin, wherever they are. */
const KNOWN_KEY = /(?<![a-z0-9])(?:sk-|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|AKIA|AIza)[\w-]{12,}/gi;

/** Redact common credentials before text reaches logs or diagnostic exports. */
export function redactSensitiveText(input: string): string {
  return redactSensitiveConfigCommandsInText(input)
    // A value without quotes gets those of its name, so that JSON stays JSON.
    .replace(SECRET_FIELD, (_, field: string, nameQuote = '', quote?: string, opened?: string) =>
      quote ? `${field}${quote}${REDACTED}${quote}` : `${field}${opened ?? nameQuote}${REDACTED}${opened ? '' : nameQuote}`)
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, `Bearer ${REDACTED}`)
    .replace(/(:\/\/[^\s/:@"']*:)[^\s/@"']+@/g, `$1${REDACTED}@`)
    .replace(KNOWN_KEY, REDACTED);
}
