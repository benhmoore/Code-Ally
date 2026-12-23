import type { CommandResult } from '../../CommandResult.js';

/** The words of a result, whichever way they are shown. */
export function resultText(result: CommandResult): string {
  switch (result.kind) {
    case 'notice': return result.text;
    case 'report': return result.markdown;
    case 'error': return [result.message, result.usage].filter(Boolean).join('\n');
    default: throw new Error(`Nothing to read in ${JSON.stringify(result)}`);
  }
}
