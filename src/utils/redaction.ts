import { redactSensitiveConfigCommandsInText } from '../config/configCommandPrivacy.js';

const SECRET_NAME = '(?:api[_-]?key|search[_-]?api[_-]?key|authorization|access[_-]?token|refresh[_-]?token|password|secret)';
/** Also inside JSON, where the name has quotes, and in JSON that is a string itself, where they are escaped. */
const SECRET_FIELD_PATTERN = new RegExp(`(\\b${SECRET_NAME}\\b(?:\\\\*["'])?\\s*[=:]\\s*)(\\\\*["'])?(?!null\\b)([^\\s,"'{}[\\]\\\\]+)`, 'gi');

/** Redact common credentials before text reaches logs or diagnostic exports. */
export function redactSensitiveText(input: string): string {
  return redactSensitiveConfigCommandsInText(input)
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED]')
    .replace(SECRET_FIELD_PATTERN, '$1$2[REDACTED]');
}
